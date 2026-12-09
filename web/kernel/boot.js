/* vibeOS kernel — the ui registry and the boot sequence. Loaded last of the
 * kernel files; never hot-reloads.
 *
 * The ui is the set of ES modules the loader names in UI_FILES, each imported
 * as a blob URL from its text — the served file, or system/ui/<name>.js in
 * the workspace — and merged into one namespace, UI.api. Nothing in the
 * kernel names a ui function directly: the few it calls (openWindow,
 * launchApp, paintDock, …) are the delegates at the bottom of this file,
 * which resolve through UI.api at call time. That is what makes the ui
 * replaceable under a running kernel.
 */

// Shown only on the hosted page (index.html still loads /_vercel/insights).
// Self-hosted images strip that tag; no script means no banner and track() is
// already a no-op there.
const ANALYTICS_DISMISS_KEY = 'vibeos-analytics-dismissed';
const OPEN_SOURCE_URL = 'https://github.com/caffeinum/vibeOS';

function hostedBuildCollectsAnalytics() {
  try { return !!document.querySelector('script[src*="_vercel/insights"]'); }
  catch { return false; }
}

function paintAnalyticsBar() {
  if (!hostedBuildCollectsAnalytics()) return;
  try { if (localStorage.getItem(ANALYTICS_DISMISS_KEY)) return; } catch {}
  if (document.getElementById('analyticsBar')) return;
  const bar = document.createElement('div');
  bar.id = 'analyticsBar';
  bar.setAttribute('role', 'status');
  const msg = document.createElement('span');
  msg.className = 'analytics-msg';
  msg.appendChild(document.createTextNode(
    'This hosted build stores analytics about how you use vibeOS, which may include a masked recording of the screen. If you\u2019d rather not, '));
  const link = document.createElement('a');
  link.href = OPEN_SOURCE_URL;
  link.target = '_blank';
  link.rel = 'noopener';
  link.textContent = 'run the open-source build yourself';
  msg.appendChild(link);
  msg.appendChild(document.createTextNode('.'));
  bar.appendChild(msg);
  const dismiss = document.createElement('button');
  dismiss.type = 'button';
  dismiss.className = 'analytics-dismiss';
  dismiss.textContent = 'Got it';
  dismiss.setAttribute('aria-label', 'Dismiss analytics notice');
  dismiss.onclick = () => {
    try { localStorage.setItem(ANALYTICS_DISMISS_KEY, '1'); } catch {}
    track('analytics_banner_dismiss');
    bar.remove();
  };
  bar.appendChild(dismiss);
  (document.body || document.documentElement).appendChild(bar);
}

/* ---------- the windows, held by the kernel --------------------------

   A window is a record here: which app, with what options, its state bag,
   and the chrome element the ui built for it. The ui paints; the kernel
   remembers. On reload_ui every record is painted again by the new ui —
   the same state bag, the geometry read off the old chrome — so a Settings
   pane comes back on its tab, the Browser on its page, an app window
   running its module again, and the chat from ChatLog.

   What a window subscribed to (VM.on, Sync.onRun, a ResizeObserver, the
   VM's screen borrowed into a pane) is registered on the chrome element
   itself through Windows.onDispose and run by Windows.dispose: on close,
   before a repaint, on a Settings tab switch, and when a reload retires the
   old chrome. Element-owned, not record-owned, because during a trial the
   old chrome and the candidate's both exist for the same record and each
   must undo only its own.
   -------------------------------------------------------------------- */

const Windows = {
  list: [],   // every open window, in open order: { id, spec, state, el, done }
  seq: 0,
  z: 10,
  offset: 0,

  // spec: { id (a shell app id, or ''), title, badge, w, h, render (an
  // export name, or a function), opts }. Renderers get (body, win, opts,
  // state).
  track(spec) {
    if (!spec || !spec.title) throw new Error('a window needs a title');
    const rec = { id: String(++this.seq), spec, state: {}, el: null, done: Promise.resolve() };
    this.list.push(rec);
    return rec;
  },
  stamp(rec, el) { el.dataset.win = rec.id; },
  attach(rec, el) { rec.el = el; this.stamp(rec, el); },
  // A record whose chrome never got built: the renderer threw before
  // attach(). Left in the list it is a window with no element, and every
  // later reload_ui trial died reading its geometry — blaming the candidate
  // for a ghost no file edit could remove.
  untrack(rec) { this.list = this.list.filter(r => r !== rec); },
  rec(el) {
    const id = el && el.dataset ? el.dataset.win : undefined;
    const rec = this.list.find(r => id !== undefined && r.id === id);
    if (!rec) throw new Error('not an open window: ' + (el && el.className));
    return rec;
  },
  place() {
    const at = { left: (60 + (this.offset % 5) * 34) + 'px', top: (60 + (this.offset % 5) * 28) + 'px', zIndex: String(++this.z) };
    this.offset++;
    return at;
  },
  raise(el) { el.style.zIndex = ++this.z; },
  onDispose(el, fn) {
    if (!el || !el.dataset || el.dataset.win === undefined) throw new Error('onDispose: not a window chrome');
    if (typeof fn !== 'function') throw new Error('onDispose: not a function');
    (el.__disposers || (el.__disposers = [])).push(fn);
  },
  dispose(el) {
    const list = el.__disposers || [];
    el.__disposers = [];
    for (const fn of list) fn();
  },
  close(el) {
    const rec = this.rec(el);
    this.dispose(el);
    this.list = this.list.filter(r => r !== rec);
    el.remove();
  },
  byApp(id) { return this.list.filter(r => r.spec.id === id); },
};

/* ---------- the ui registry --------------------------------------------

   Hot reload is: read every ui file again (stored or served), refuse the
   set if one does not parse, import them all, then TRY the candidate
   before it is live — paint the dock and every open window from it into
   detached elements, with each window's own state bag — and only when all
   of that succeeded retire the old chrome and put the candidate's in its
   place. A candidate that throws or rejects while painting goes nowhere:
   its subscriptions are undone, the previous ui is put back, the windows
   it touched are repainted by that ui, and the error is the result. The
   prototype swapped first and painted second, which left a module whose
   default() threw live, with every window of its kind wiped, and the tool
   saying it was applied.
   -------------------------------------------------------------------- */

// A ui module whose import never settles (a top-level await that hangs, an
// import of one) would otherwise hang reload_ui — the tool call never
// returning, the turn never ending — and hang the boot with no chat and no
// bar. A classic-script os.js could not do that; the split can, so every
// import and every trial paint is raced against a deadline that names the
// file or the window.
const UI_IMPORT_MS = 10000, UI_PAINT_MS = 15000;
function deadline(promise, ms, what) {
  let timer;
  const late = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${what} did not settle in ${ms / 1000} s`)), ms); });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

const UI = {
  api: null,        // the merged exports of every ui module, or null before boot
  previous: null,   // during a trial: the ui that is still live on the desktop
  source: {},       // 'ui/chat.js' -> 'served' | 'stored'
  bootMs: 0,
  stop: null,       // undoes the live ui's menubar subscriptions (from its start())
  swaps: 0,         // reloads applied this page

  live() {
    if (!this.api) throw new Error('the ui is not loaded yet');
    return this.api;
  },

  // The ui that owns the desktop right now. During a trial UI.api is the
  // candidate (its renderers resolve siblings through live()), but a kernel
  // event in that window — the machine reaching 'ready', a create_app — must
  // paint the LIVE dock with the ui that is live, or a candidate that then
  // failed had already painted the real dock.
  stable() { return this.previous || this.live(); },

  // The text of one ui file for this boot: the workspace copy when the loader
  // read one and this boot may use it, the served file otherwise. The loader
  // already decided the recovery and ?safe=1 cases by handing over no stored
  // set at all, so this asks nothing about them again.
  async text(file, { stock }) {
    const stored = !stock && window.__vibeosBoot.stored && window.__vibeosBoot.stored.files[file];
    if (stored !== null && stored !== undefined && stored !== false && stored.trim()) return { text: stored, source: 'stored' };
    return { text: await fetchServed(file), source: 'served' };
  },

  // A blob URL is a fresh module every time; the same URL would be cached
  // and re-importing it would hand back the old namespace.
  async importText(text, file) {
    const url = URL.createObjectURL(new Blob([text], { type: 'text/javascript' }));
    try { return await deadline(import(url), UI_IMPORT_MS, `importing system/${file}`); }
    finally { URL.revokeObjectURL(url); }
  },

  // Every module's exports in one object. Two modules exporting the same
  // name would shadow each other silently, and the later file would win by
  // load order; refuse that instead.
  merge(namespaces) {
    const api = {};
    for (const [file, ns] of namespaces) {
      for (const key of Object.keys(ns)) {
        if (key in api) throw new Error(`ui export "${key}" is defined twice (${file} and an earlier ui file)`);
        api[key] = ns[key];
      }
    }
    return api;
  },

  // Import every ui file, stored or served. A stored copy that fails to
  // import is named in the recovery bar and its served file is used instead:
  // a page with no windows at all is not a better outcome than a stock chat.
  async load({ stock }) {
    const t0 = performance.now();
    const namespaces = [];
    const source = {};
    for (const file of UI_FILES) {
      let picked = await this.text(file, { stock });
      let ns;
      try { ns = await this.importText(picked.text, file); }
      catch (e) {
        if (picked.source !== 'stored') throw e;
        recoveryBar(`Your edited system/${file} failed to load, so the served one is running.`, e.message);
        picked = await this.text(file, { stock: true });
        ns = await this.importText(picked.text, file);
      }
      namespaces.push([file, ns]);
      source[file] = picked.source;
    }
    this.api = this.merge(namespaces);
    this.source = source;
    this.bootMs = Math.round(performance.now() - t0);
  },

  // Paint the desktop from the live ui: the menubar, the dock, the first
  // window. Everything the boot needs a ui for, in one place, so the boot
  // can try a stored ui and fall back to the served one when it cannot.
  async open() {
    if (this.stop) this.stop();
    this.stop = this.live().start();
    await deadline(paintDock(), UI_PAINT_MS, 'painting the dock');
    // The agent chat is not opened on first paint — Start (win95 taskbar) or
    // another dock entry opens it when the person is ready. So a stored chat
    // (or window chrome) that cannot paint was found only when the person
    // opened it: an empty window, no input, no bar, and no way to ask the
    // agent to fix it. Paint it once into a chrome that is never put in the
    // document, as reload_ui's trial does, and let the boot's fallback take
    // over when it fails.
    if (['ui/chat.js', 'ui/windows.js'].some(f => this.source[f] === 'stored')) {
      await deadline(this.probeChat(), UI_PAINT_MS, 'painting the chat');
    }
  },
  async probeChat() {
    const api = this.live();
    const rec = { id: 'probe-chat', spec: api.SHELL.chat, state: {}, el: null };
    let el = null;
    try {
      const built = api.build(rec, {});
      el = built.el;
      await built.done;
    } finally {
      if (el) { try { Windows.dispose(el); } catch {} }
    }
  },

  // The hot path: { ok, ... } for the tool, never a throw for a ui that is
  // merely broken. `stock` reloads the served files whatever the workspace
  // holds.
  async reload({ stock = false } = {}) {
    const t0 = performance.now();
    const picked = [];
    for (const file of UI_FILES) {
      const stored = stock ? null : await Workspace.readStoredSystem(file);
      const text = stored !== null && stored.trim() ? stored : await fetchServed(file);
      const source = stored !== null && stored.trim() ? 'stored' : 'served';
      const syntax = moduleParseError(text);
      if (syntax) return { ok: false, file: 'system/' + file, error: `system/${file} does not parse: ${syntax} — the ui was not touched; fix the file and call reload_ui again` };
      picked.push({ file, text, source });
    }
    const namespaces = [];
    for (const { file, text } of picked) {
      try { namespaces.push([file, await this.importText(text, file)]); }
      catch (e) { return { ok: false, file: 'system/' + file, error: `system/${file} failed to import: ${e.message} — the ui was not touched` }; }
    }
    let api;
    try { api = this.merge(namespaces); }
    catch (e) { return { ok: false, error: e.message + ' — the ui was not touched' }; }
    let trial;
    try { trial = await this.trial(api); }
    catch (e) {
      return { ok: false, error: `the new ui failed while painting ${e.__where || 'the desktop'}: ${e.message} — the previous ui is still running, its windows repainted; fix the file and call reload_ui again` };
    }
    const repainted = this.swap(api, trial);
    this.source = Object.fromEntries(picked.map(p => [p.file, p.source]));
    this.swaps++;
    return { ok: true, hot: true, ms: Math.round(performance.now() - t0), repainted, sources: this.source };
  },

  // Paint everything from the candidate into elements that are not in the
  // document. The candidate has to be UI.api while it paints: renderers
  // resolve their siblings through UI.live() (a SettingsApp reached from
  // openSettings, the SHELL the dock lists), so the candidate is only
  // reachable through the registry.
  async trial(api) {
    const prev = this.api;
    const dock = document.createElement('div');
    dock.id = 'dock';
    const built = [];
    this.api = api;
    this.previous = prev;
    try {
      try { await deadline(api.paintDock(dock), UI_PAINT_MS, 'painting the dock'); }
      catch (e) { e.__where = 'the dock'; throw e; }
      // A window the kernel opens while a renderer is awaited (the previous
      // ui builds it, through stable()) is a record the candidate has not
      // painted; go round until every record has its candidate chrome.
      for (;;) {
        const pending = Windows.list.filter(rec => !built.some(([r]) => r === rec));
        if (!pending.length) break;
        for (const rec of pending) {
          if (!Windows.list.includes(rec)) continue;   // closed while an earlier renderer was awaited
          try {
            const { el, done } = api.build(rec, prev.geometry(rec.el));
            built.push([rec, el]);
            await deadline(done, UI_PAINT_MS, `painting the window "${rec.spec.title}"`);
          } catch (e) { e.__where = `the window "${rec.spec.title}"`; throw e; }
        }
      }
    } catch (e) {
      this.api = prev;
      this.previous = null;
      // The candidate's paints subscribed things and may have moved
      // state-owned nodes (the machine's screen) into their bodies; undo
      // the first, and let the previous ui take the second back.
      for (const [, el] of built) { try { Windows.dispose(el); } catch {} }
      for (const [rec] of built) {
        if (!Windows.list.includes(rec)) continue;   // closed during the trial
        try { await prev.repaint(rec); }
        catch (e2) { console.error('repaint after a failed ui trial failed too:', e2); }
      }
      throw e;
    }
    this.previous = null;
    return { built, dock };
  },

  // The candidate painted everything: retire the old chrome and put the
  // candidate's where it was, same records, same state bags. Returns how
  // many windows that was.
  swap(api, { built, dock }) {
    if (this.stop) this.stop();
    let swapped = 0;
    for (const [rec, el] of built) {
      if (!Windows.list.includes(rec)) { Windows.dispose(el); continue; }   // closed during the trial
      const old = rec.el;
      Windows.dispose(old);
      old.replaceWith(el);
      Windows.attach(rec, el);
      swapped++;
    }
    document.getElementById('dock').replaceWith(dock);
    this.api = api;
    this.stop = api.start();
    return swapped;
  },
};

// The kernel's few calls into the ui, resolved at call time — to the ui
// that owns the desktop, never to a candidate mid-trial.
function openWindow(spec) { return UI.stable().openWindow(spec); }
function focusOrOpen(spec) { return UI.stable().focusOrOpen(spec); }
function launchApp(app) { return UI.stable().launchApp(app); }
function paintDock() { return UI.stable().paintDock(); }
function openSettings(tab) { return UI.stable().openSettings(tab); }

// A step before the machine and the ui start that never answered stalled
// the whole desktop: nothing painted, no event (beads-tavc.13.7.4). Each
// storage step is bounded here; when one runs out, the boot goes on without
// it and the bar names it. The step may still finish later: a workspace that
// mounts late simply appears. detectMode needs none: NativeProvider.probe
// aborts its own request at 400 ms. Gen.probe bounds its own request.
const STEP_MS = 15000;
function bounded(step, promise) {
  let timer;
  const late = new Promise((_, rej) => { timer = setTimeout(() => rej(Object.assign(new Error(`${step} did not answer in ${STEP_MS / 1000} s`), { name: 'TimeoutError' })), STEP_MS); });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

async function detectMode() {
  const native = await NativeProvider.probe();
  CAP = native ? NativeProvider : BrowserProvider;
}

// A reload key or a closed tab took a whole conversation with the agent with it.
// The chat lives in memory until chat persistence lands, and even after, an
// agent mid-turn is work in flight. Ask before leaving when there is something
// to lose; our own reload_os sets the flag and is not asked about.
window.__vibeosUnsaved = () => {
  try {
    if (window.__vibeosIntentionalUnload) return false;
    return Chat.turns.length > 0 || !!Chat.running;
  } catch { return false; }
};
window.addEventListener('beforeunload', (e) => {
  if (!window.__vibeosUnsaved()) return;
  e.preventDefault();
  e.returnValue = '';   // the browser shows its own "leave page?" prompt; the text is not ours to set
});

// The boot flag clears when the OS is shown to work, which is the machine
// answering a command — not the desktop painting, which a kernel/machine.js
// fork that breaks VM.exec does perfectly. The echo computes its answer in
// the guest ($((a+b))), so a parser that hands back the typed line does not
// pass. A page with no machine (no libv86, no WebAssembly) is finished once
// it has painted. A machine that fails, or an echo that does not come back,
// is the fork's fault only when a kernel file is stored: on the served
// kernel it is the network, the CDN or the load, and the next boot running
// stock would change nothing. No timer: a slow boot is not a broken one, and
// the loader's pagehide rule covers a person who leaves before the answer.
const LIVENESS_EXEC_MS = 30000;
// Session replay (beads-tavc.3.2): the hosted page only, half of browsers
// (drawn once, kept in vibeos-replay), and never on the boot's clock: it is
// injected after the desktop painted, the page loaded and the browser went
// idle. replay.js (served-only) holds the masking; the server refuses team
// browsers, bots and a month near Hexclave's replay quota.
const REPLAY_KEY = 'vibeos-replay';

function startReplayWhenIdle(tries = 0) {
  const inject = () => {
    if (navigator.webdriver || !HexEvents.hosted() || HexEvents.state === 'off') return;
    // A replay joins the Hexclave user the browser's first event mints; until
    // that post has answered there is no user, and the server says no.
    if (HexEvents.state !== 'on') { if (tries < 30) setTimeout(() => startReplayWhenIdle(tries + 1), 2000); return; }
    try {
      let arm = localStorage.getItem(REPLAY_KEY);
      if (arm !== 'on' && arm !== 'off') {
        arm = crypto.getRandomValues(new Uint8Array(1))[0] & 1 ? 'on' : 'off';
        localStorage.setItem(REPLAY_KEY, arm);
      }
      if (arm !== 'on') return;
    } catch { return; }
    const s = document.createElement('script');
    s.src = BASE + 'replay.js';
    s.async = true;
    document.head.appendChild(s);
  };
  const idle = () => window.requestIdleCallback ? requestIdleCallback(inject, { timeout: 10000 }) : setTimeout(inject, 2000);
  if (document.readyState === 'complete') idle();
  else addEventListener('load', idle, { once: true });
}

function watchLiveness() {
  bootPainted();
  const forked = () => window.__vibeosBoot.source === 'stored';
  let decided = false;
  const decide = async (state) => {
    if (decided) return;
    if (state === 'unavailable') { decided = true; return bootFinished(); }
    if (state === 'failed') {
      decided = true;
      return forked() ? bootBroken('the machine failed to boot under a stored kernel: ' + VM.detail) : bootFinished();
    }
    if (state !== 'ready') return;
    decided = true;
    const a = 100 + Math.floor(Math.random() * 900), b = 100 + Math.floor(Math.random() * 900);
    const want = 'vibeos-alive-' + (a + b);
    try {
      const out = await VM.exec(`echo vibeos-alive-$((${a}+${b}))`, LIVENESS_EXEC_MS);
      if (!String(out).split('\n').some(line => line.trim() === want)) throw new Error('the echo came back as ' + JSON.stringify(String(out).slice(0, 120)));
      bootFinished();
    } catch (e) {
      if (forked()) bootBroken('the machine did not answer a command under a stored kernel: ' + e.message);
      else { console.warn('the machine did not answer the boot\'s first command:', e.message); bootFinished(); }
    }
  };
  VM.on(state => { decide(state); });
  decide(VM.state);
}

// A boot that finishes behind another tab says so in the tab's title
// (beads-tavc.13.2). A hidden tab starves the boot, and a person who switched
// away while it ran had no sign it was done: measured on prod, a boot hidden
// at load was ready 20 s after the tab came back, after 240 s of nothing. The
// title goes back the moment the tab is seen. No notification: that would be
// a permission prompt on a first visit.
const READY_TITLE = '\u25cf vibeOS: ready';
function markReadyWhileHidden() {
  const mark = () => {
    if (document.visibilityState !== 'hidden' || document.title === READY_TITLE) return;
    const was = document.title;
    document.title = READY_TITLE;
    const seen = () => {
      if (document.visibilityState === 'hidden') return;
      document.removeEventListener('visibilitychange', seen);
      if (document.title === READY_TITLE) document.title = was;
    };
    document.addEventListener('visibilitychange', seen);
  };
  VM.on((s, transition) => { if (s === 'ready' && transition) mark(); });
  if (VM.state === 'ready') mark();
}

(async () => {
  // The loader runs the kernel files in order whatever happened to the one
  // before, so a kernel file that failed to parse shows up here as its
  // globals missing. Say which, rather than the first ReferenceError.
  for (const [name, defined] of [['VM', typeof VM], ['Workspace', typeof Workspace], ['Agent', typeof Agent], ['Theme', typeof Theme]]) {
    if (defined === 'undefined') throw new Error('kernel incomplete: ' + name + ' is not defined — an earlier kernel file failed to load (see the error before this one)');
  }
  const recovering = window.__vibeosBoot.recovering;
  // Paint the saved theme before anything else, or a light-mode desktop
  // flashes dark for the length of the first two awaits. ?stock=1 wears the
  // served look too: a theme id may name a block only the fork's os.css has.
  Theme.load({ stock: recovering || !!window.__vibeosBoot.stock });
  await detectMode();
  await Gen.probe();
  // The workspace before the machine: the machine's snapshot lives in it, so
  // the boot has to know where the workspace is to find one. This is a
  // handle lookup and a permission query — milliseconds, no gesture, and a
  // folder that needs re-granting is left pending exactly as before.
  let wsState;
  try { wsState = await bounded('reopening your workspace (browser storage)', Workspace.restore()); }
  catch (e) {
    if (e.name !== 'TimeoutError') throw e;
    wsState = 'timeout';
    recoveryBar('Your saved workspace did not open, so this session started without it.', e.message);
  }
  // No folder mounted yet: use private browser storage so the desktop, VM, and
  // agent work without a picker. A real folder is opt-in in Settings ›
  // Workspace. When a previous folder needs re-granting, mount OPFS for this
  // session only so idb still holds the handle for "Reopen last folder".
  if (!Workspace.open && canStoreWorkspace && wsState !== 'timeout') {
    try {
      await bounded('opening private browser storage', Workspace.mountPrivate({ remember: wsState !== 'needs-permission' }));
    } catch (e) {
      if (e.name === 'TimeoutError') recoveryBar('Private browser storage did not open, so files are not saved this session.', e.message);
    }
  }
  // Start the machine BEFORE the key modal. It is an in-page overlay that is
  // awaited, so booting after it left the VM at 'off' until the user dealt with
  // the modal — two slow things in series, with the desktop looking dead in
  // between. The VM needs no key, so it must not wait for one.
  // A probe that fails or does not answer (VM.available throws) goes to
  // boot(), which probes again and turns it into a failed boot or a fallback
  // with its event (beads-tavc.13.7.3), never a silent 'off'.
  VM.available().then(ok => ok ? VM.boot() : VM.set('unavailable'), () => VM.boot());
  Sync.start();   // 60s by default; each tick no-ops until the VM and a folder exist

  // The ui comes up behind the key modal too: its files are fetched while
  // the person reads the modal, and the menubar paints as soon as they load.
  // A stored ui that loads but cannot paint the desktop — a chat whose
  // renderer throws, or rejects — is put aside for the served one here and
  // now, with the bar naming what failed: there is nothing to try it against
  // before this, and a boot that died here left the next boot stock without
  // saying which file.
  await UI.load({ stock: recovering });
  Chat.load();
  try { await UI.open(); }
  catch (e) {
    const stored = Object.entries(UI.source).filter(([, src]) => src === 'stored').map(([f]) => 'system/' + f);
    if (!stored.length) throw e;
    for (const rec of [...Windows.list]) { try { rec.el ? Windows.close(rec.el) : Windows.untrack(rec); } catch {} }
    recoveryBar('Your edited ui failed to paint the desktop, so the served ui is running.', stored.join(', ') + ': ' + e.message);
    await UI.load({ stock: true });
    await UI.open();
  }
  // The funnel had a 21-second hole in it: `to_web_app` (the landing click)
  // and then nothing until `vm_ready`, which is a CDN boot away. 62% of /app
  // visits never reached a machine and there was no way to tell whether they
  // left at two seconds having seen nothing or at fifteen having waited — a
  // leak nobody can locate is not one you can fix. These three say when the
  // desktop was usable, when the person first asked it for something, and how
  // long they waited to do it.
  // os and mobile as on vm_ready (beads-tavc.82): a phone read needs phones in
  // the denominator, not only the devices that got a machine.
  track('app_open', { ms: Math.round(performance.now()), ...uaClass() });
  paintAnalyticsBar();

  // The machine's ready handler, registered after the ui is up and run at
  // once if the machine got there first: it ends in a dock repaint, and a boot
  // that reached 'ready' behind the modal used to find no dock to paint. On
  // the transition only: a repaint (the lease landing, a snapshot) also
  // announces 'ready', and this must not install the CLI or sync again.
  const onReady = async () => {
    GuestBridge.start();
    // The CLI lives in the VM's RAM, so it is re-added each boot. A slow guest
    // can time this out; that is a missing convenience, not a broken desktop,
    // and it must not surface as the red "vibeOS hit an error" bar — which is
    // exactly what an unhandled rejection from this listener did.
    try { await GuestBridge.install(); }
    catch (e) { console.warn('guest CLI not installed this boot:', e.message); }
    // A fresh machine has none of the user's files. Sync once now rather than
    // waiting up to a minute for the timer — until this runs, the workspace
    // exists on disk but not in the VM the agent is about to run commands in.
    if (Workspace.open) { try { await Sync.auto(); } catch {} }
    await paintDock();
  };
  VM.on((s, transition) => { if (s === 'ready' && transition) onReady(); });
  if (VM.state === 'ready') onReady();
  // A model connected or forgotten changes what an app on // @requires ai
  // can do: the dock greys or ungreys it, the way the machine's 'ready' does
  // for shell.
  Gen.on(() => { Promise.resolve().then(paintDock).catch(e => console.warn('dock repaint after a model change failed:', e)); });
  // The same for an agent through vibeos-mcp: one whose client samples is a
  // model for apps the moment it pairs, and none when it leaves.
  RemoteBridge.on(() => { Promise.resolve().then(paintDock).catch(e => console.warn('dock repaint after an agent change failed:', e)); });
  // Open the agent chat (and offer connect/login when no model is here).
  // Exposed for e2e and for Start; Browser and Settings need no model.
  window.__vibeosOpenChat = () => focusOrOpen(UI.live().SHELL.chat);
  // Back from sign-up: /api/hosted may have answered before the chat could open.
  if (typeof Welcome !== 'undefined') Welcome.maybe();
  else console.warn('kernel has no Welcome (a fork of kernel/agent.js older than the login flow): no welcome line. Settings › Design › Take the update');
  window.__vibeosOpenAgent = () => UI.live().openAgent();
  watchLiveness();
  markReadyWhileHidden();
  startReplayWhenIdle();
  // No key modal on a first visit (beads-tavc.13). The auto offer that went
  // live 2026-10-04 left 18% of devices that never touched it reaching
  // vm_ready, against 72-93% without it, and it showed no lift in
  // connections. The modal opens from Start and the chat as before.
  if (Workspace.open && Workspace.private && canPickDirectory) {
    try {
      if (!sessionStorage.getItem('vibeos-persist-hint')) {
        sessionStorage.setItem('vibeos-persist-hint', '1');
        Chat.line('Using private browser storage for now. To keep your apps and chat on disk across sessions, pick a folder in Settings › Workspace → Choose folder….');
      }
    } catch {}
  }
  if (window.__vibeosBoot.source === 'served' && window.__vibeosBoot.storedFailed) {
    recoveryBar('Your edited OS didn’t finish booting last time, so you’re getting the stock one.',
                'Fix the system/ files in your workspace (or delete them) and reload. Your files and apps are untouched.');
  }
  if (recovering) {
    recoveryBar('The last boot didn’t finish, so this one skipped your saved theme.',
                'Your theme is still stored. You can set it again in Settings › Design, or just ignore this.');
  }
})();
