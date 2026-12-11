/* vibeOS kernel — the machine. This file never hot-reloads.
 *
 * The OS is files under public/app, and the loader in index.html boots them
 * in order: os.css, then kernel/machine.js, kernel/net.js, kernel/workspace.js,
 * kernel/agent.js, kernel/boot.js as classic scripts, then the ui/*.js ES
 * modules through the registry in kernel/boot.js. Each file is the served
 * copy unless system/<same path> exists in the workspace, in which case yours
 * boots — and a copy that fails to boot is skipped on the next load. The
 * kernel is what an edit of the ui must never lose: the emulator, the relay
 * socket, the workspace handles, the chat log, an agent turn in flight.
 * Kernel edits apply on reload_os; ui edits apply on reload_ui.
 */

// Product events, so "46 people opened /app" can become "and this is what
// happened next". Deliberately coarse: no URLs, no key state, and no prompt
// text but one — the first a browser ever sends, redacted, under a visible
// notice (FirstPrompt below).
//
// In the self-hosted image every one of these is dropped, and it is the
// DELETION that does it, not this guard: the build strips the insights tag
// from index.html (scripts/image/localize-index.mjs), so window.va is never
// defined. Restore that tag and every call site here starts sending events out
// of a container whose whole claim is that nothing leaves the box — and
// selfcontained.mjs would catch it, which is the only reason this is a
// tripwire and not a landmine. Adding a track() call is free; making window.va
// exist in the image is not.
//
// Every event is also posted to /api/events (Hexclave, dual-write while its
// counts are checked against Vercel's). Same gate as the Vercel half and the
// analytics banner in boot.js — the insights tag, so the mirror and the image
// make zero requests — plus how that tag's own script answered: a page served
// by something with no /_vercel/insights (a static server, a mirror that kept
// the tag) has no /api either, and the browser has already logged the
// script's 404, so this sends nothing rather than a second failed request.
// The decision waits for `load` (the script is deferred, its timing entry
// lands after). Where the script loaded but the route still fails, the first
// post is the only one: the rest of the page sends nothing, never a retry per
// event. That first post is also the one that mints this browser's anonymous
// Hexclave user, so later events wait for it rather than racing it.
const HexEvents = {
  state: 'first', // first | waiting | sending | on | off
  queue: [],
  buffer: [],
  flushTimer: null,
  _flushHooks: false,
  COLLAPSE: new Set(['guest_rpc', 'mcp_call', 'app_ai_call', 'agent_did']),
  hosted() {
    try {
      const tag = document.querySelector('script[src*="_vercel/insights"]');
      if (!tag) return false;
      const entry = performance.getEntriesByName(tag.src)[0];
      return !(entry && entry.responseStatus >= 400);
    } catch { return false; }
  },
  post(body) {
    return fetch('/api/events', {
      method: 'POST', keepalive: true, credentials: 'same-origin',
      headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
  },
  hold(evt) { if (this.queue.length < 50) this.queue.push(evt); },
  _collapse(batch) {
    const tallies = new Map();
    for (const evt of batch) {
      if (!this.COLLAPSE.has(evt.name)) continue;
      const row = tallies.get(evt.name);
      if (!row) tallies.set(evt.name, { data: evt.data ? { ...evt.data } : {}, n: 1 });
      else {
        row.n++;
        if (evt.data) Object.assign(row.data, evt.data);
      }
    }
    if (!tallies.size) return batch;
    const out = [];
    const done = new Set();
    for (const evt of batch) {
      if (!this.COLLAPSE.has(evt.name)) { out.push(evt); continue; }
      if (done.has(evt.name)) continue;
      done.add(evt.name);
      const { data, n } = tallies.get(evt.name);
      const row = { name: evt.name };
      if (n > 1 || Object.keys(data).length) {
        row.data = { ...data };
        if (n > 1) row.data.count = String(n);
      }
      out.push(row);
    }
    return out;
  },
  _scheduleFlush() {
    if (this.flushTimer != null) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      this.flush(false);
    }, 5000);
  },
  _armFlush() {
    if (this._flushHooks) return;
    this._flushHooks = true;
    addEventListener('pagehide', () => this.flush(true));
    addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') this.flush(true); });
  },
  flush(beacon) {
    if (this.state !== 'on' || !this.buffer.length) return;
    if (this.flushTimer != null) { clearTimeout(this.flushTimer); this.flushTimer = null; }
    const batch = this._collapse(this.buffer);
    this.buffer = [];
    const body = batch.length === 1 ? batch[0] : batch;
    const json = JSON.stringify(body);
    if (beacon && navigator.sendBeacon) {
      navigator.sendBeacon('/api/events', new Blob([json], { type: 'application/json' }));
      return;
    }
    this.post(body).catch(() => {});
  },
  _enqueue(evt) {
    if (this.buffer.length >= 50) this.flush(false);
    if (this.buffer.length < 50) this.buffer.push(evt);
    if (this.buffer.length >= 20) this.flush(false);
    else this._scheduleFlush();
  },
  start() {
    if (!this.hosted()) { this.state = 'off'; this.queue = []; return; }
    const first = this.queue.shift();
    if (!first) { this.state = 'first'; return; }
    this.state = 'sending';
    this.post(first).then(r => r.ok || r.status === 202 || r.status === 400, () => false).then(up => {
      this.state = up ? 'on' : 'off';
      const held = this.queue; this.queue = [];
      if (!up) return;
      this._armFlush();
      for (const e of held) this._enqueue(e);
    });
  },
  send(evt) {
    try {
      if (this.state === 'off') return;
      if (this.state === 'on') { this._enqueue(evt); return; }
      this.hold(evt);
      if (this.state !== 'first') return;
      if (document.readyState === 'complete') { this.start(); return; }
      this.state = 'waiting';
      addEventListener('load', () => { try { this.start(); } catch { this.state = 'off'; } }, { once: true });
    } catch { this.state = 'off'; }
  },
};

// `hexOnly` props ride the Hexclave row and never reach Vercel: the first
// prompt's text is the one such prop (FirstPrompt below).
// No error text in analytics (tavc.3.10): it can echo typed input, a provider's
// body or terminal output. Dropped here too, for a forked caller that still sends it.
const ERROR_TEXT = new Map([['gen_failed', 'error'], ['portal_failed', 'reason'], ['vm_restore_failed', 'error']]);
const SNAPSHOT_REASONS = new Set(['manual', 'first boot', 'apt install']);
// vm_failed's reason (beads-tavc.70.2): a fixed code read off the error, never
// its words. lib/event-guard.ts keeps the same list and sends anything else
// as 'other'. no-jspi: unkernel needs WebAssembly JSPI (Chrome and Edge have
// it; Safari and Firefox do not), so its arm fails there at once.
// An unkernel 'other' names the boot step that threw (beads-tavc.70.6): kernel
// (the module, the support check, createKernel), disk (deciding the saved
// disk), probe (the guest's first answers), mnt (/mnt and the last steps
// before ready). The step only, never the words.
const BOOT_FAILURES = ['no-jspi', 'unsupported', 'load', 'distro', 'unreachable', 'timeout', 'no-answer', 'probe', 'guest-exit', 'other', 'other-kernel', 'other-disk', 'other-probe', 'other-mnt'];
const BOOT_STEPS = ['kernel', 'disk', 'probe', 'mnt'];
function bootFailure(e, step) {
  const code = bootCode(e);
  return code === 'other' && BOOT_STEPS.includes(step) ? 'other-' + step : code;
}
function bootCode(e) {
  if (e && (e.fallbackReason === 'unreachable' || e.fallbackReason === 'timeout')) return e.fallbackReason;
  const m = String((e && e.message) || e);
  return /no JSPI|JSPI test/.test(m) ? 'no-jspi'
    : /cannot run unkernel/.test(m) ? 'unsupported'
    : /dynamically imported module|Importing a module script failed|error loading dynamically|Failed to fetch|NetworkError|Load failed/i.test(m) ? 'load'
    : /distro|Range requests/.test(m) ? 'distro'
    : /did not answer/.test(m) ? 'no-answer'
    : /in the guest exited/.test(m) ? 'probe'
    : /unkernel guest (ended|crashed)/.test(m) ? 'guest-exit'
    : 'other';
}
function restoreFailure(message) {
  return /did not restore within/.test(message) ? 'timeout'
    : /did not answer on the serial line/.test(message) ? 'no-answer'
    : /timed out/.test(message) ? 'exec-timeout'
    : /superseded by a cold boot/.test(message) ? 'superseded'
    : 'other';
}
// The most properties one event may carry: /api/events (vibeos-landing
// lib/event-guard.ts MAX_PROPS, held equal by its test) refuses the WHOLE
// event over it. vm_ready reached the old 8 with iso_ms (beads-tavc.13.7.2),
// one more and it would have vanished from the funnel with nothing said. So
// an event over the ceiling is still sent, and loses properties of its own,
// never the ones track() adds: the experiment arms and the device stamp are
// what an A/B read splits on, and a row without them counts quietly wrong.
// What is dropped is named on the console and in the desktop's error log.
const EVENT_MAX_PROPS = 12;
const KEPT_PROPS = ['arm', 'engine', 'ds'];
function capProps(name, data) {
  const entries = Object.entries(data);
  if (entries.length <= EVENT_MAX_PROPS) return data;
  const kept = entries.filter(([k]) => KEPT_PROPS.includes(k));
  const own = entries.filter(([k]) => !KEPT_PROPS.includes(k));
  const room = Math.max(0, EVENT_MAX_PROPS - kept.length);
  const dropped = own.slice(room).map(([k]) => k);
  const msg = `analytics: ${name} has ${entries.length} properties, over the ${EVENT_MAX_PROPS} /api/events takes; sent without ${dropped.join(', ')}`;
  console.error(msg);
  try { if (typeof logError === 'function') logError(msg, 'track', false); } catch {}
  return Object.fromEntries([...own.slice(0, room), ...kept]);
}
function track(name, data, hexOnly) {
  try {
    if (data && ERROR_TEXT.has(name)) { data = { ...data }; delete data[ERROR_TEXT.get(name)]; }
    if (BootArm.EVENTS.has(name) && BootArm.arm) data = { ...data, arm: BootArm.arm };
    if (EngineArm.EVENTS.has(name) && EngineArm.arm) data = { ...data, engine: EngineArm.arm };
    if (name === 'app_open' && EngineArm.inScope()) data = { ...data, eligible: EngineArm.eligible };
    if (DeviceStamp.EVENTS.has(name) && DeviceStamp.id) data = { ...data, ds: DeviceStamp.id };
    const evt = { name };
    if (data) evt.data = capProps(name, Object.fromEntries(Object.entries(data).map(([k, v]) => [k, String(v)])));
    window.va && window.va('event', evt);
    // A new object: va may hold the one it was handed (its queue) and read it later.
    HexEvents.send(hexOnly ? { name, data: capProps(name, { ...evt.data, ...Object.fromEntries(Object.entries(hexOnly).map(([k, v]) => [k, String(v)])) }) } : evt);
  } catch {}
}

// The boot-progress experiment (beads-tavc.14): people left a cold boot at a
// median 15.5 s, watching a pill that said "vm starting…" and nothing else.
// Arm b shows how far the boot is and that the chat works already; arm a is
// the desktop as it was. One draw per browser, kept in localStorage — the
// anonymous Hexclave id is an httpOnly cookie the page cannot hash, and a
// stored coin is the same split. Only where the events go (the hosted page):
// the mirror and the image have no arm and stay as they were, and so does a
// browser whose storage throws, rather than a new draw on every visit.
// One random id per browser on the sign-up events (vibeos-yc, 10-15,
// beads-tavc.16.17): the try-free click is anonymous and the account is a new
// user id, so `ds` is the only thing that joins them per device. Random and
// stored, never derived from the person or the browser; /auth/email reads and
// writes the same key (lib/device-stamp.ts). Storage that throws: no stamp,
// never a shared placeholder.
const DeviceStamp = {
  KEY: 'vibeos-ds',
  EVENTS: new Set(['try_free_click', 'sign_up_hop_blocked', 'sign_up_email_sent', 'sign_up_code_ok', 'sign_up_returned', 'account_created', 'credits_granted']),
  _id: undefined,
  get id() {
    if (this._id !== undefined) return this._id;
    this._id = null;
    try {
      let id = localStorage.getItem(this.KEY);
      if (!/^[0-9a-f]{16}$/.test(id || '')) {
        id = Array.from(crypto.getRandomValues(new Uint8Array(8)), b => b.toString(16).padStart(2, '0')).join('');
        localStorage.setItem(this.KEY, id);
      }
      this._id = id;
    } catch {}
    return this._id;
  },
};

// tavc.14 passed (10-23): every hosted device gets the progress card, so the
// arm is 'b' wherever HexEvents records, kept on the boot events for a week
// so the reads before and after line up (tavc.42). The mirror and the image
// have no arm. The coin that drew it, and its localStorage key, are gone.
const BootArm = {
  EVENTS: new Set(['app_open', 'vm_ready', 'vm_left_booting', 'boot_progress_shown', 'boot_start_now_click']),
  _arm: undefined,
  get arm() {
    if (this._arm === undefined) this._arm = HexEvents.hosted() ? 'b' : null;
    return this._arm;
  },
};

// The engine experiment (beads-tavc.70, pm's G0 spec): does a machine that is
// ready in under a second, where ffmpeg and node jobs finish, raise the share
// of devices whose agent does work? One draw per browser, kept in
// localStorage like the boot arm was: 50/50 from 12-05, then 80% unkernel /
// 20% v86 for NEW draws (UNKERNEL_SHARE, tavc.70.1, after the first clean
// daily read). A device that already holds an arm keeps it, so a read across
// the switch weighs the arms by draw date. Only on the hosted page, vibeos.sh
// (the mirror, the image and previews never draw and stay on v86), and only
// on a browser's first visit: a returning device keeps the machine it has
// (its v86 snapshot, its apt installs) and is not in the experiment. `engine`
// rides app_open, vm_ready and agent_did as the arm drawn, a value we set.
// ?engine=unkernel|v86 still picks the engine for that page and leaves the
// arm alone. Team devices are left out at read time
// (scripts/team-devices.json). Storage that throws: no arm and v86. LIVE
// since 12-05 (tavc.70; tavc.58's read closed, keep card off).
// vm_ready.seconds counts from VM.bootStarted on both engines, the engine's
// boot entry after its HEAD probe, so unkernel's wasm and distro download is
// inside it as libv86, its wasm and the disk are for v86.
// Eligibility (tavc.70.3): unkernel needs WebAssembly JSPI (Suspending and
// promising). Chrome and Edge have it; Safari and Firefox do not, and there
// unkernel failed at 0 s (vm_failed reason no-jspi, tavc.70.2). So JSPI gates
// the draw rather than being an outcome: a first visit without it draws
// nothing, stores nothing and boots v86, so it is never enrolled. A device
// that already holds 'unkernel' and has no JSPI keeps its arm on its events
// (it is in the read as drawn) and boots v86, sent once per page as
// vm_fallback { from: 'unkernel', reason: 'no-jspi' }. app_open carries
// eligible true|false wherever the arm could be drawn, so the read can hold
// the v86 arm to eligible devices.
const EngineArm = {
  LIVE: false,
  KEY: 'vibeos-engine-arm',
  ARMS: ['v86', 'unkernel'],
  HOSTS: ['vibeos.sh', 'www.vibeos.sh'],
  EVENTS: new Set(['app_open', 'vm_ready', 'agent_did']),
  UNKERNEL_SHARE: 0.8,
  // u is uniform in [0, 1); a 32-bit draw, so the share is exact to 2^-32.
  draw(u = crypto.getRandomValues(new Uint32Array(1))[0] / 2 ** 32) {
    return u < this.UNKERNEL_SHARE ? 'unkernel' : 'v86';
  },
  _arm: undefined,
  fellBack: '',        // 'no-jspi': this page holds 'unkernel' and boots v86
  get eligible() {
    try { return typeof WebAssembly === 'object' && typeof WebAssembly.Suspending === 'function' && typeof WebAssembly.promising === 'function'; }
    catch { return false; }
  },
  // vibeos.sh by name: this runs before the insights script has loaded, so
  // HexEvents.hosted() cannot yet tell a mirror that kept the tag apart.
  inScope() { return this.LIVE && this.HOSTS.includes(location.hostname) && HexEvents.hosted(); },
  get arm() {
    if (this._arm !== undefined) return this._arm;
    this._arm = null;
    if (!this.inScope()) return null;
    try {
      let a = localStorage.getItem(this.KEY);
      if (!this.ARMS.includes(a)) {
        if (a !== null) console.warn('engine arm: ' + this.KEY + ' holds ' + String(a).slice(0, 40) + ', not an arm; left out');
        if (a !== null || localStorage.getItem('vibeos-first-seen') !== null) return null;
        if (!this.eligible) return null;
        a = this.draw();
        localStorage.setItem(this.KEY, a);
      }
      this._arm = a;
    } catch {}
    return this._arm;
  },
};

// The text of the first prompt a browser ever sends, so we learn what people
// try to build (operator-approved, beads-2taw). Only where HexEvents records
// at all — the hosted page; the mirror and the image strip the insights tag —
// and only with the chat's visible notice up while nothing has been sent from
// this browser. Later prompts are never recorded. Keys, emails and phone
// numbers are replaced before anything leaves the tab, then the text is cut to
// the event guard's 200 chars (lib/event-guard.ts MAX_VALUE_CHARS).
const FIRST_PROMPT_MAX = 200;
const FIRST_PROMPT_REDACT = [
  [/\bsk-[A-Za-z0-9_-]{8,}/g],                              // OpenAI / Anthropic (sk-ant-…) keys
  [/\b(?:gh[pousr]_|github_pat_|xox[abposr]-|AKIA|AIza|glpat-|hf_)[A-Za-z0-9_-]{10,}/g],
  [/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}\b/g],  // email
  [/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}(?:\.[A-Za-z0-9_-]+)?/g],     // JWT
  [/\b[0-9a-fA-F]{32,}\b/g, m => /\d/.test(m)],             // long hex (not 'aaaa…')
  [/[A-Za-z0-9+/_-]{32,}={0,2}/g, m => /\d/.test(m) && /[A-Za-z]/.test(m)],  // a token, not a long path or word
  [/(?:\+\d{1,3}[\s.-]?)?(?:\(\d{2,4}\)[\s.-]?)?\d{2,4}(?:[\s.-]?\d{2,4}){2,4}\b/g,
    m => m.replace(/\D/g, '').length >= 9 || /^\+|\(/.test(m)],               // a phone, not a date or a size
];
function redactPrompt(text) {
  let s = String(text).replace(/\s+/g, ' ').trim();
  for (const [re, is] of FIRST_PROMPT_REDACT) s = s.replace(re, m => (!is || is(m)) ? '[redacted]' : m);
  if (s.length > FIRST_PROMPT_MAX) {
    s = s.slice(0, FIRST_PROMPT_MAX);
    if (/[\uD800-\uDBFF]$/.test(s)) s = s.slice(0, -1);
  }
  return s;
}
const FirstPrompt = {
  KEY: 'vibeos-first-prompt-sent',
  sent() { try { return localStorage.getItem(this.KEY) === '1'; } catch { return false; } },
  // The notice: shown exactly when a send now would record its text.
  notice() { return !this.sent() && HexEvents.state !== 'off' && HexEvents.hosted(); },
  // Consumes the once-per-browser slot: the redacted text to record, or null
  // when nothing may be recorded (not hosted, or this browser already sent).
  take(text) {
    if (!this.notice()) return null;
    try { localStorage.setItem(this.KEY, '1'); } catch {}
    return redactPrompt(text);
  },
};
// Vercel's insights script records the page view itself (so not through
// track(), which would add a custom Vercel event); this is its Hexclave half,
// once per page load.
try {
  let referrer = '';
  try { referrer = document.referrer ? new URL(document.referrer).host : ''; } catch {}
  HexEvents.send({ name: '$page-view', data: { path: location.pathname, referrer } });
} catch {}

/* ---------- capability providers ------------------------------------- */

// Chrome forbids file pickers inside a cross-origin iframe, which is exactly
// where a published artifact runs. So "can I store a workspace" and "can I
// reach the user's actual disk" are different questions, and the second one
// depends on how the page is embedded, not on the browser.
const inCrossOriginFrame = (() => {
  try { return window.self !== window.top && !window.top.location.origin; }
  catch { return true; }
})();
const canPickDirectory = ('showDirectoryPicker' in window) && !inCrossOriginFrame;
const canStoreWorkspace = canPickDirectory || !!(navigator.storage && navigator.storage.getDirectory);

// null, a string, NaN and 0 all used to run with whatever setTimeout made of
// them; a timeout that is not a number is a bug in the caller, so say so.
const checkTimeout = (timeoutMs) => {
  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) throw new Error('timeoutMs must be a positive integer');
};

const BrowserProvider = {
  name: 'browser', label: 'Browser',
  supports: {
    files:    canStoreWorkspace,     // a workspace exists (disk or private store)
    disk:     canPickDirectory,      // it is genuinely THEIR folder
    write:    canStoreWorkspace,
    get shell() { return VM.state === 'ready'; },   // the VM's shell, not yours
    get tty() { return VM.ttyState === 'ready'; },  // a byte stream on the VM's second serial line
    process:  false,     // host processes; workers are a different thing
    get net() { return Net.available; },  // raw TCP through the relay (kernel/net.js): on whenever the relay is on, off with it
    get ai() { return Gen.forApps || Gen.viaAgent; },   // a model an app can call (kernel/agent.js Gen.ask): a pasted key, a ChatGPT login, or the connected agent's (MCP sampling)
    get image() { return Gen.forImageGen; },   // Gen.askImage: a pasted OpenAI key or a ChatGPT login
    usb:      'usb' in navigator,
    serial:   'serial' in navigator,
    hid:      'hid' in navigator,
    midi:     'requestMIDIAccess' in navigator,
    camera:   !!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia),
    clipboard:!!(navigator.clipboard && navigator.clipboard.readText),
    codegen:  true,
  },
  async list(dir) {
    const h = dir || Workspace.root;
    if (!h) throw new Error('No folder open.');
    const out = [];
    for await (const [name, handle] of h.entries()) out.push({ name, handle, dir: handle.kind === 'directory' });
    out.sort((a, b) => (b.dir - a.dir) || a.name.localeCompare(b.name));
    return out;
  },
  async read(handle) { return (await handle.getFile()).text(); },
  // Real, once the background Linux is up — but it is the VM's shell, on the
  // VM's disk. Never the user's machine. The capability table says so.
  async shell(cmd, timeoutMs = 600000) { checkTimeout(timeoutMs); return VM.exec(cmd, timeoutMs); },
  tty(holder) { return VM.tty(TTY_PORTS[0], holder); },
};

const NativeProvider = {
  name: 'native', label: 'Native binary',
  supports: { files:true, disk:true, write:true, shell:true, process:true, net:true, usb:true,
              serial:true, hid:true, midi:true, camera:true, clipboard:true, codegen:true, tty:false,
              get ai() { return Gen.forApps || Gen.viaAgent; },
              get image() { return Gen.forImageGen; } },
  base: 'http://127.0.0.1:4571',
  // Only when something says a helper is there: the helper's own page sets
  // localStorage vibeos-native, or the url carries ?native=1. A plain visit
  // used to dial 127.0.0.1:4571 on every load, and the browser logs that
  // ERR_CONNECTION_REFUSED itself — no try/catch reaches the console line.
  wanted() {
    try { if (localStorage.getItem('vibeos-native')) return true; } catch {}
    try { return new URLSearchParams(location.search).get('native') === '1'; } catch { return false; }
  },
  async probe() {
    if (!this.wanted()) return false;
    const c = new AbortController(); const t = setTimeout(() => c.abort(), 400);
    try { return (await fetch(this.base + '/health', { signal: c.signal })).ok; }
    catch { return false; } finally { clearTimeout(t); }
  },
  async list(path='~') { return (await (await fetch(`${this.base}/fs?path=${encodeURIComponent(path)}`)).json()); },
  async shell(cmd, timeoutMs = 600000) {
    checkTimeout(timeoutMs);
    const r = await fetch(this.base + '/exec', { method:'POST',
      headers: {'content-type':'application/json'}, body: JSON.stringify({ cmd, timeoutMs }) });
    return (await r.json()).stdout;
  },
};

let CAP = BrowserProvider;
// S_IFMT classes of a 9p inode mode, named so a filter reads as what it keeps.
const INODE_TYPES = { 0x8000: 'file', 0x4000: 'dir', 0xA000: 'symlink', 0x1000: 'fifo', 0xC000: 'socket', 0x2000: 'chardev', 0x6000: 'blockdev' };
function inodeType(mode) {
  const t = INODE_TYPES[mode & 0xF000];
  if (!t) throw new Error(`unknown 9p inode mode ${mode.toString(8)}`);
  return t;
}

// Served both at the root (local dev) and at /app (vibeos.sh, no trailing
// slash). Relative URLs resolve differently in those two cases, so derive the
// directory once rather than guessing.
// BASE is defined by the loader in index.html.
const V86_ASSETS = BASE + 'v86/';
// How long a boot waits on one small request or storage call before calling
// it failed (beads-tavc.13.7.3).
const PROBE_MS = 15000;

// Three machines. Alpine is the default: a 256 MB ext4 disk cut into 128 KB
// zstd chunks (91 MB on the wire, fetched as the kernel touches them), apk
// works, and it reaches a shell in 10-20 s (alpine-4, measured 2026-12-04:
// 11.6 s from CloudFront with the boot.txt prefetch, 9.5 s from memory)
// because its initramfs is ours (scripts/alpine/init) and there is no OpenRC
// at boot (scripts/alpine/boot.sh). BusyBox is bundled (7 MB ISO, 5-7 s, no package manager). Debian is
// the same streaming trick on a 1 GB disk with apt, and takes minutes. Built
// by scripts/alpine/build.sh and scripts/debian/build.sh.
// A build in progress boots from public/debian-dev/ (build.sh copies its
// output there) by pointing this at new URL('../debian-dev/', location.href).href.
// image-bases.js (loaded by index.html, not an OS file) overrides this when
// the disks are served locally — the self-contained image. Absent, or absent
// an entry, this is unchanged.
const DEBIAN_CDN = 'https://d3je35hqch090t.cloudfront.net/debian-4/';
const DEBIAN_BASE = window.__vibeosImageBases?.debian ?? DEBIAN_CDN;
// A build in progress boots from public/alpine-dev/ (git-ignored; build.sh
// copies its output there) by pointing this at new URL('../alpine-dev/', location.href).href.
// alpine-4 (beads-tavc.13.7.5): the same packages as alpine-2, with OpenRC
// gone from the boot (scripts/alpine/boot.sh does its four services' work).
const ALPINE_CDN = 'https://d3je35hqch090t.cloudfront.net/alpine-4/';
// The build before. A snapshot of it (it has no build name) restores onto its
// own disk, so a returning machine keeps what it installed; only a cold boot
// gets alpine-4. The self-contained image carries alpine-4 alone, so there an
// alpine-2 snapshot cannot run: it is kept, with the reason and Forget in the
// Machine tab, and the machine cold-boots without writing over it.
const ALPINE_2_CDN = 'https://d3je35hqch090t.cloudfront.net/alpine-2/';
// The BusyBox ISO is bundled (v86/, the CDN-down fallback); its source
// manifest and the ISO's canonical copy live under this CDN prefix.
const BUSYBOX_CDN = 'https://d3je35hqch090t.cloudfront.net/busybox-2/';
const ALPINE_BASE = window.__vibeosImageBases?.alpine ?? ALPINE_CDN;
// The v86 config of an Alpine build at base: the default image, and the
// earlier build a snapshot still restores onto (IMAGES.alpine.earlier).
function alpineConfig(base) {
  return {
    bzimage: { url: base + 'bzImage' },
    initrd:  { url: base + 'initrd' },
    // acpi on, and GPE 1 masked, both measured on Alpine's 6.6 linux-lts:
    // without v86's ACPI tables the kernel reads the MP table and panics in
    // setup_IO_APIC (NULL deref at 0.4s); with them, v86 answers the PCI
    // hotplug GPE with "every slot ejected" and the kernel removes the IDE
    // controller, the NIC and the 9p device one by one, so /dev/sda never
    // appears. acpi_mask_gpe=0x01 keeps the devices; noapic instead hangs
    // the IDE probe waiting for IRQ 14.
    cmdline: 'root=/dev/sda rw rootfstype=ext4 modules=ext4 console=ttyS0 acpi_mask_gpe=0x01 loglevel=3',
    acpi: true,
    hda: { url: base + 'chunk.img.zst', async: true, use_parts: true,
           fixed_chunk_size: 128 * 1024, size: 256 * 1024 * 1024 },
  };
}
const IMAGES = {
  alpine: {
    id: 'alpine', label: 'Alpine', blurb: 'streamed 91 MB disk, apk works, usually 10-20 s to a shell — longer on a busy machine',
    // The same budget as the bundled image: 20-40 s measured, and a laptop on
    // battery with the tab in the background is slower by more than 2x.
    memoryMB: 128, bootTimeoutMs: 120000,
    // What the boot's progress is measured against (VM.progress): the guest
    // instructions a cold boot runs to the prompt, and the seconds it usually
    // takes. alpine-4, measured 2026-12-04 (VM.emu's counter at 'ready',
    // three cold boots of the build served locally): 2033, 2031 and 2030 M
    // in 9.0-9.5 s; from the CDN 11.6 s twice, 14.8 s on a cold edge.
    // alpine-2 with OpenRC ran 2695-2712 M in 14.5 s the same way, 17.6-18 s
    // from the CDN. busybox 502 M twice in 7.8 s; debian-4 12.7 G (the counter
    // wrapped twice) in 75 s.
    bootInstructions: 2.03e9, typicalSeconds: 12,
    preflight: ALPINE_BASE + 'bzImage',
    warm: ALPINE_BASE + 'boot.txt',
    // The GPL source offer (beads-tavc.67.2): every package in this build with
    // its version, license and source. From the CDN prefix of the build, even
    // when a container serves the disk itself.
    sources: ALPINE_CDN + 'SOURCES.txt',
    // Snapshots carry it (Snapshots.header); earlier names the builds whose
    // snapshots still restore, each onto its own disk and with its own
    // source offer ('' is a snapshot with no build name).
    build: 'vibeos-alpine-4',
    // In the self-contained image alpine-2 is known but not carried (null):
    // its snapshot is kept, not restored and not deleted (beads-tavc.13.7.5.1).
    earlier: {
      '': window.__vibeosImageBases?.alpine ? null : { config: () => alpineConfig(ALPINE_2_CDN), sources: ALPINE_2_CDN + 'SOURCES.txt' },
    },
    config: () => alpineConfig(ALPINE_BASE),
    dhcp: 'ifconfig eth0 up; udhcpc -i eth0 -n -q 2>&1 | tail -1',
    ip: "ifconfig eth0 | grep -o 'inet addr:[0-9.]*' | cut -d: -f2",
    // The same ne2k and the same BusyBox ifconfig as the bundled image: a
    // restored card receives nothing until the driver resets it (see boot).
    netReset: 'ifconfig eth0 down; ifconfig eth0 up',
    // Measured on alpine-2: /sys/class/net/lo/flags is 0x8 after boot (no UP),
    // and a connect to 127.0.0.1 hangs until curl's --max-time, so the
    // Browser's localhost never answered on the default image.
    tty: "setsid sh -c 'TERM=xterm exec sh </dev/ttyS1 >/dev/ttyS1 2>&1' & wait $!",
    loopback: 'ifconfig lo up',
    shellLine: VibeOSTools.SHELL_LINES.alpine,
  },
  busybox: {
    id: 'busybox', label: 'BusyBox', blurb: 'tiny: bundled 5 MB ISO, boots in about 10 s, no package manager',
    memoryMB: 64, bootTimeoutMs: 120000,
    // Our own build since beads-tavc.67.1 (vibeos-landing scripts/busybox:
    // Buildroot 2026.02.3, Linux 6.18.7, BusyBox 1.37.0), replacing v86
    // upstream's linux4.iso, which ships no source and is no longer served
    // (beads-tavc.67.4).
    // busybox-2 boots with tsc=reliable (beads-tavc.13.8): busybox-1's kernel
    // marked v86's TSC unstable and ran on the PIT, which loses ticks, so the
    // guest's clock lagged wall time. Boot time is unchanged: from memory both
    // boot in 4.1-4.7 s (linux4 5.6-6.1 s); the ISO download from the page's
    // host adds 2-3 s and is most of a cold boot's variance.
    // 364, 364 and 363 M instructions to the prompt over three cold boots
    // (2026-12-02, VM.emu's counter at 'ready'); linux4.iso ran 502 M.
    bootInstructions: 3.64e8, typicalSeconds: 10,
    sources: BUSYBOX_CDN + 'SOURCES.txt',
    // Snapshots carry it, and only one of this build restores (Snapshots.header).
    build: 'vibeos-busybox-2',
    config: () => ({ cdrom: { url: V86_ASSETS + 'vibeos-busybox-2.iso' } }),
    dhcp: 'udhcpc -i eth0 -n -q 2>&1 | tail -1',
    ip: "ifconfig eth0 | grep -o 'inet addr:[0-9.]*' | cut -d: -f2",
    netReset: 'ifconfig eth0 down; ifconfig eth0 up',
    // linux4.iso booted with lo DOWN (measured: `ifconfig lo` shows no UP flag
    // and a connect to 127.0.0.1 hangs until the timeout instead of being
    // refused), so nothing on localhost — a dev server, the Browser — works
    // until someone brings it up. Debian's systemd does this itself.
    // The second serial line gets its own shell at boot, started from ttyS0.
    // setsid so it owns ttyS1 (Ctrl-C reaches what it runs). A background
    // job of the INTERACTIVE shell, never `( … & )`: a subshell has no job
    // control, so its `&` sets SIGINT to SIG_IGN, the exec'd shell keeps that
    // as "ignored at entry" and hands it to every child — measured: ^C
    // echoed, `sleep 100` stayed, `kill -INT` from ttyS0 did nothing either.
    // `wait $!` reaps the job (setsid forks and its parent exits at once), so
    // no `[1]+ Done` notice lands in the next exec's output. null when an
    // image bakes its own getty for ttyS1.
    tty: "setsid sh -c 'TERM=xterm exec sh </dev/ttyS1 >/dev/ttyS1 2>&1' & wait $!",
    loopback: 'ifconfig lo up',
    shellLine: VibeOSTools.SHELL_LINES.busybox,
  },
  debian: {
    id: 'debian', label: 'Debian', blurb: 'full: streamed 1 GB disk, apt works, slow — 70 to 90 s to a shell, longer on a busy machine',
    memoryMB: 256, bootTimeoutMs: 360000,
    bootInstructions: 1.27e10, typicalSeconds: 80,
    preflight: DEBIAN_BASE + 'bzImage',
    warm: DEBIAN_BASE + 'boot.txt',
    sources: DEBIAN_CDN + 'SOURCES.txt',
    config: () => ({
      bzimage: { url: DEBIAN_BASE + 'bzImage' },
      initrd:  { url: DEBIAN_BASE + 'initrd' },
      // console-getty races the autologin serial getty for ttyS0 and sometimes
      // wins, leaving a login: prompt the desktop cannot get past. Mask it here
      // as well as in the image so an older image still boots usably. getty@tty1
      // is the VGA console: its login: prompt sat in the Machine pane after a
      // boot that had already succeeded on ttyS0, and read as a machine stuck.
      cmdline: 'root=/dev/sda rw console=ttyS0 net.ifnames=0 loglevel=3 systemd.mask=console-getty.service systemd.mask=getty@tty1.service systemd.hostname=vibeos',
      hda: { url: DEBIAN_BASE + 'chunk.img.zst', async: true, use_parts: true,
             fixed_chunk_size: 128 * 1024, size: 1024 * 1024 * 1024 },
    }),
    // udev may rename eth0 to enp0s5 before we get here; ask for whatever is not lo.
    dhcp: 'IF=$(ls /sys/class/net | grep -v ^lo$ | head -1); dhclient -1 $IF 2>&1 | tail -1',
    ip: "ip -4 -o addr show $(ls /sys/class/net | grep -v ^lo$ | head -1) | grep -o 'inet [0-9.]*' | cut -d' ' -f2",
    // dhclient -1 daemonises once it has a lease, and the snapshot carries
    // that daemon: measured on debian-4, every restore's dhcp started another
    // (pids 400 and 454 after one restore), each renewing on its own timer.
    // The old one goes before the bounce; the new one re-adds the route the
    // bounce drops (its "RTNETLINK answers: File exists" is the address that
    // stayed, not a failure).
    netReset: 'IF=$(ls /sys/class/net | grep -v ^lo$ | head -1); pkill -x dhclient; ip link set $IF down; ip link set $IF up',
    // debian-4 bakes a serial-getty on ttyS1 (scripts/debian/Dockerfile:
    // autologin root, TERM=xterm), so the line is owned from boot and a
    // boot-time shell from ttyS0 would be a second reader on it.
    tty: null,
    shellLine: VibeOSTools.SHELL_LINES.debian,
  },
};

// A CORS proxy is the natural fit here and it is what v86's `fetch` backend is
// designed around — but that backend is NOT in the published npm build (0.5.445
// ships wisp, ws and inbrowser only; `fetch` exists on master). So the working
// option today is WISP: a websocket protocol carrying real TCP, which is
// strictly more capable anyway — TLS and apt work over it, and they cannot over
// a CORS proxy. Off by default; a VM with no network is the safer default.
// Our own WISP server, running as a Vercel function next to the site. The
// public one stays available as a fallback while ours is in beta.
// Our own relay, verified end to end: the guest gets a lease and reaches the
// internet through it. The public one stays as a fallback.
const NET_DEFAULT = 'wisps://vibeos.sh/api/wisp';
const NET_OURS = 'wisps://wisp.mercurywork.shop/';

/* ---------- snapshots: the machine as a file ---------------------------

   v86 can serialise the whole machine — RAM, CPU, devices, the 9p mount —
   into one ArrayBuffer, and restore it into a freshly constructed emulator.
   That makes a booted machine restorable in seconds instead of re-running
   the kernel, and it is what lets an apt install outlive a reload: the
   Debian disk is streamed and its writes live only in memory.

   One snapshot per image, at system/vm-<image>.state in the workspace, or
   in private browser storage when no workspace is open. gzip on the way in:
   the state is RAM plus every device, and for BusyBox that includes the
   7.7 MB CD image v86 keeps in memory — measured 51.2 MB of state, 30.9 MB
   on disk, 1.2 s to save. The gzip trailer carries the raw size, so a stat
   reports both without reading the file back.

   Every verb takes the store to use — {root, where, private} — and none
   resolves one for itself. The store a boot looks in is pinned on the VM
   for the life of that boot (VM.store), and that is the only store a
   snapshot is ever written to: resolving it at write time meant that a
   workspace folder waiting to be re-granted at boot (so the boot looked in
   private storage, found nothing and ran the kernel) and re-granted within
   the 10 s auto-snapshot had a fresh cold machine written over the good
   snapshot in the folder.

   When the snapshot was taken is the instant BEFORE save_state, and it
   travels inside the file, in the gzip header's MTIME (bytes 4–7, seconds
   since the epoch, the field the format defines for "when the original
   was made"; CompressionStream leaves it zero). The file's own mtime is
   after save_state + gzip + write — 1.2 s on BusyBox, 4.7 s on Debian —
   so a disk edit inside that window read as newer than the machine and
   was 'differs' forever after a restore instead of being pushed in. A
   sidecar json would carry milliseconds, but it is a second file that a
   copy, a sync or a hand edit can separate from the state it describes;
   the header cannot be. The cost is one-second resolution: an edit that
   landed on disk in the same second the snapshot started counts as after
   it, and the disk is the truth in that second too.
   -------------------------------------------------------------------- */

const Snapshots = {
  path(image) { return 'system/vm-' + image + '.state'; },

  // Where a snapshot would go right now: the open workspace, else private
  // browser storage.
  async current() {
    if (Workspace.open) return { root: Workspace.root, where: Workspace.label, private: Workspace.private };
    const priv = await this.privateStore();
    if (priv) return priv;
    throw new Error('nowhere to keep a snapshot: no workspace is open and this browser has no private storage');
  },

  async privateStore() {
    if (!navigator.storage || !navigator.storage.getDirectory) return null;
    return { root: await navigator.storage.getDirectory(), where: 'private browser storage', private: true };
  },

  same(a, b) { return a.root === b.root ? Promise.resolve(true) : a.root.isSameEntry(b.root); },

  // null when there is none. Sizes are bytes: on disk, and the raw state.
  // A file too short to be gzip, or without its magic, is reported rather
  // than thrown: a 0-byte file made the trailer DataView throw RangeError,
  // which the boot read as "could not look for a snapshot" and the Machine
  // tab showed raw, with no Forget button for the file that caused it.
  async stat(image, store) {
    const st = await Workspace.statPath(this.path(image), store.root);
    if (!st) return null;
    const info = { image, bytes: st.size, rawBytes: null, savedAt: null, where: store.where, corrupt: '' };
    const head = this.header(new Uint8Array(await st.file.slice(0, 256).arrayBuffer()), st.size, image);
    if (head.corrupt) { info.corrupt = head.corrupt; info.keep = !!head.keep; }
    else {
      info.rawBytes = new DataView(await st.file.slice(-4).arrayBuffer()).getUint32(0, true);
      info.savedAt = head.takenAt;
      info.build = head.build ?? null;
    }
    return info;
  },

  // One verdict on the first bytes for stat and read alike: a file read()
  // would take that stat() calls unusable is a machine restored without a
  // time, and every disk file would then read as newer than it.
  //
  // An image that names its build (IMAGES[].build) writes it into the gzip
  // header's FNAME field, and only a snapshot of that build is usable: the
  // snapshot is the whole RAM, kernel and initramfs included, so a BusyBox
  // machine saved from linux4.iso restored onto vibeos-busybox-1.iso kept
  // running the old kernel and userland under the new image's name and
  // source offer (measured, beads-tavc.67.1). Unusable means what it does for
  // any refused snapshot: the boot discards it and cold-boots, and the
  // Machine tab says why and offers Forget. An image's earlier builds
  // (IMAGES[].earlier, keyed by build name, '' for none) are usable too, and
  // restore onto their own disk (VM.restore).
  header(head, size, image) {
    if (size === 0) return { corrupt: 'the snapshot file is empty (0 bytes)' };
    if (size < 18 || head[0] !== 0x1f || head[1] !== 0x8b) return { corrupt: `the snapshot file is not what this desktop writes (${size} bytes, no gzip header)` };
    const takenAt = new DataView(head.buffer, head.byteOffset).getUint32(4, true) * 1000;
    if (!takenAt) return { corrupt: 'the snapshot does not say when it was taken (written by an older desktop), so a disk edit since could not be told from a file it holds' };
    const want = IMAGES[image] && IMAGES[image].build;
    if (want) {
      const build = this.build(head);
      const earlier = IMAGES[image].earlier || {};
      if (build !== want && !Object.hasOwn(earlier, build ?? '')) return { corrupt: `the snapshot is of ${build ? 'build ' + build : 'an older build of this image'}, and this page boots ${want}: the saved machine carries its own kernel, so it can't run on this one` };
      // An earlier build this page knows but does not carry: unusable here,
      // and kept (VM.boot), since another page can still run it.
      if (build !== want && earlier[build ?? ''] === null) return { corrupt: `the snapshot is of ${build ? 'build ' + build : 'an earlier build of this image'}, whose disk this page does not carry`, keep: true };
      return { takenAt, build };
    }
    return { takenAt };
  },

  // The gzip FNAME field (FLG bit 3: a NUL-terminated name after the
  // 10-byte header), or null when the file has none.
  build(head) {
    if (!(head[3] & 0x08)) return null;
    const end = head.indexOf(0, 10);
    return end > 10 ? new TextDecoder().decode(head.subarray(10, end)) : null;
  },

  async read(image, store) {
    const gz = await Workspace.readBytesPath(this.path(image), store.root);
    const head = this.header(gz.subarray(0, 256), gz.length, image);
    if (head.corrupt) throw new Error(head.corrupt);
    const stream = new Blob([gz]).stream().pipeThrough(new DecompressionStream('gzip'));
    return new Response(stream).arrayBuffer();
  },

  // build: the build the machine runs (VM.bootedBuild), which after a
  // restore of an earlier build is that one's, not the image's current.
  async write(image, state, store, takenAt, build) {
    if (!Number.isInteger(takenAt) || takenAt <= 0) throw new Error('a snapshot must say when it was taken');
    const stream = new Blob([state]).stream().pipeThrough(new CompressionStream('gzip'));
    let gz = new Uint8Array(await new Response(stream).arrayBuffer());
    const seconds = Math.floor(takenAt / 1000);
    new DataView(gz.buffer, gz.byteOffset, gz.byteLength).setUint32(4, seconds, true);
    if (build) {
      if (gz[3] & 0x1e) throw new Error('the compressor wrote optional gzip header fields; the snapshot cannot carry its build');
      const name = new TextEncoder().encode(build + '\0');
      const tagged = new Uint8Array(gz.length + name.length);
      tagged.set(gz.subarray(0, 10)); tagged[3] |= 0x08; tagged.set(name, 10); tagged.set(gz.subarray(10), 10 + name.length);
      gz = tagged;
    }
    await Workspace.writeBytesPath(this.path(image), gz, store.root);
    return { image, bytes: gz.length, rawBytes: state.byteLength, savedAt: seconds * 1000, where: store.where };
  },

  async forget(image, store) {
    if (!(await Workspace.statPath(this.path(image), store.root))) return false;
    await Workspace.removePath(this.path(image), store.root);
    return true;
  },
};

// The serial ports with a shell behind VM.tty. One entry: a second port is
// another uart flag and another boot-time line.
const TTY_PORTS = [1];

// A tty start or a lease that failed is tried again on these delays, then
// only on demand (the Terminal opening, api.tty(), a tty app's window). A
// tab busy with something else — a 4K video wallpaper, measured in the field
// on debian — made the restore's reader count miss its 10 s once, and that
// one miss was 'failed' for the rest of the session while the same probe by
// hand answered in 310 ms.
const TTY_RETRY_MS = [2000, 5000, 15000];
const NET_RETRY_MS = [2000, 5000, 15000];
// The guest's default route, read from the kernel: /proc/net/route is the same
// on every image whatever its ip/route tools are, tab-separated,
// destination in the second column. A count, so the answer is a number or a
// failure, never a guess.
const DEFAULT_ROUTE_CMD = "cut -f2 /proc/net/route | grep -c '^00000000$'";

const APT_INSTALL = /\bapt(-get)?\b[^|;&]*\binstall\b/;

// The shell prompt at the end of the serial line: busybox `~% ` / `~# `,
// debian `root@vibeos:~# `.
const PROMPT_TAIL = /(?:[\w.@()-]*:)?~[%#$]\s*$/;
// The ttyS1 shell reads no profile (it is exec'd, not a login shell), so on
// Alpine it prints busybox's own `~ # ` — a space before the sigil — and
// then a cursor-position query (`\e[6n`, stripped before the test).
// Any cwd, not only `~`: after `cd /tmp` busybox prints `tmp% `, alpine
// `/tmp # `, bash `root@vibeos:/tmp# ` — with the home-only shape a resize
// was queued until the shell came back to ~, and the restore probe read
// "no prompt" and started a second shell over the one in /tmp. Anchored at
// a line start so a `100% ` in a program's output is not a prompt.
const TTY_PROMPT_TAIL = /(?:^|[\r\n])(?:[\w.@()-]*:)?[\w./~-]* ?[%#$] $/;
// The same prompt where it is cut off captured output, with the hostname
// spelt out. PROMPT_TAIL's class before the colon is right for "is the shell
// back" and wrong for "where does the output end": it swallowed output that
// shares the prompt line — `printf no-trailing-newline` on Alpine came back
// "" and `printf "a\nb\nc"` came back "a\nb", because
// "no-trailing-newlinevibeos:" is all word characters. Every image we build
// is hostname vibeos; BusyBox prints no hostname.
const PROMPT = '(?:(?:root@)?vibeos:)?~ ?[%#$]';
const PROMPT_STRIP = new RegExp(PROMPT + '\\s*$');
const PROMPT_AT_START = new RegExp('^' + PROMPT + '\\s*');

// What one exec returns, from the serial bytes since it typed, or null while
// the command is still running. Pure, so scripts/e2e/exec-parse.mjs can run
// it over chunks captured verbatim from the runs that broke it.
//
// Done only when THIS exec's mark comes back as a line of its own. The shell
// echoes the sentinel command first (` echo __VOSn__`), and those bytes also
// contain `__VOSn__\r\n`; a quiet machine prints the echo and the real line
// inside one 120 ms poll, so `includes(mark)` worked by luck. Under load the
// poll saw the echo alone, the exec resolved before its command had run,
// `from` for the next exec landed before this mark's real line, and a check
// for any `__VOS\d+__` then ended that one on the spot too. Measured, 5 runs
// on a loaded laptop (cold boots 10–17 s): `echo alive` returned
// "__VOS2__\nalive"; a dhcp exec ended on the previous mark and left udhcpc
// running while the next three commands were echoed by the kernel tty, each
// returning "" — 7 checks failed per run, 3 runs of 5. The same rule is what
// keeps a timed-out command's late sentinel from ending the NEXT exec with
// the wrong output, and the typed echo (`^Cecho again`, landed while the tty
// was still cooked) from passing for the result.
//
// Output ends where the shell echoes back the sentinel command we typed. CUT
// there rather than dropping the line containing it: a command whose output
// has no trailing newline — `cat` on almost any file — leaves the prompt and
// that echo on the SAME line as the last line of output, so dropping the
// line dropped the output with it. The echo may arrive with the prompt in
// front of it: `from` is taken the instant the previous exec sees its
// sentinel, and the shell prints the next `~% ` a beat later, so a queued
// exec's chunk can start `~% printf x` rather than `printf x` (2 runs in 5
// under load returned "~% printf no-newline\nno-newline"). And cut at the
// LAST echo before the mark's own line, not the first: under load the next
// exec's bytes arrived while the shell was still leaving its line editor, so
// the kernel tty echoed both lines at once (`printf x\r\n echo __VOSn__\r\n`)
// and the shell then read and echoed them again with prompts — cutting at
// the first copy returned "" (once in 11 runs, on a 12.6 s cold boot).
function execResult(chunk, cmd, mark) {
  // On the cleaned bytes, and after a bare \r too: bash's readline answers
  // Enter with `\e[?2004l\r` before the command's first output byte.
  const clean = chunk.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '');   // colour and bracketed-paste
  const done = new RegExp('(^|[\\r\\n])' + mark + '\\r?\\n');
  if (!done.test(clean)) return null;
  const body = clean.slice(0, done.exec(clean).index);
  const cut = body.lastIndexOf('echo ' + mark);
  return (cut >= 0 ? body.slice(0, cut) : body)
    .split(/\r?\n/)
    .filter(l => l.replace(PROMPT_AT_START, '').trim() !== cmd.trim())   // the terminal echoing what we typed
    .filter(l => l.trim() !== 'echo ' + mark)                             // the kernel's copy of the sentinel line
    .filter(l => !/^__VOS\d+__$/.test(l.trim()))                          // a previous mark, if `from` still landed before it
    .join('\n')
    // Strip only the prompt itself, not the line it sits on.
    .replace(PROMPT_STRIP, '')
    .trim();
}

// One socket, as far as v86 is concerned, over as many real ones as it takes.
//
// The relay is a Vercel function with maxDuration 800, so every ~13 minutes the
// WebSocket closes under a guest that is still using it. v86's WISP adapter
// does redial — libv86.js register_ws: onclose → setTimeout(register_ws, 10 s)
// — but measured with the socket closed by hand: a wget started inside those
// 10 s timed out, and nothing told the desktop the network was back, so the
// pill said "network dropped" and the pane offered a restart for a network
// that had been working again for minutes. This redials in 0.5 s instead, in
// place: v86 keeps the object it constructed, the native socket is swapped
// underneath it, and 'close' reaches v86 only once redialing has failed for
// good (five tries, 0.5/1/2/2/2 s apart).
//
// WISP semantics after a redial: the relay's stream table lived in the
// function invocation that just ended, so every guest TCP connection that was
// open at the drop is gone on the server side. Frames from CONNECT to CLOSE
// are watched here to know their ids, and once the new socket is open v86 is
// handed a CLOSE (reason 0x03, network error) for each of them, so the guest
// sees those connections fail now rather than after a TCP timeout. Frames v86
// sent during the gap are held and replayed on the new socket, minus the dead
// streams', so a connection the guest opened while this was dialing goes
// through. Open connections are dropped; new ones work. The Network pane says
// exactly that.
class RelaySocket {
  static delays = [500, 1000, 2000, 2000, 2000];

  // `probe` is for the sockets v86 itself constructs every 10 s after this has
  // given up: one dial, no backoff, so a relay that is down costs one failed
  // connection per 10 s rather than five, and a relay that comes back is found.
  // A probe that opens is the relay socket from then on, with the full
  // backoff: measured before, it kept delays = [] for its whole life, so the
  // next ~800 s expiry got no in-place redial at all and the pane said five
  // redials had failed when none had been tried.
  constructor(url, Native, { onLink, probe = false }) {
    this.url = url;
    this.Native = Native;
    this.onLink = onLink;
    this.probe = probe;
    this.delays = probe ? [] : RelaySocket.delays;
    this.__inner = null;            // the native socket of the moment; a test hook, and named so
    this.handlers = { open: new Set(), message: new Set(), close: new Set(), error: new Set() };
    this.onopen = null; this.onmessage = null; this.onclose = null; this.onerror = null;
    this._binaryType = 'blob';
    this.opened = false;            // v86 has seen 'open'; from here on it is told about no close but the last
    this.ended = false;             // closed by v86, or given up: nothing dials again
    this.attempt = 0;
    this.redials = 0;
    this.timer = null;
    this.lastError = null;
    this.streams = new Set();       // WISP stream ids with a CONNECT sent and no CLOSE either way
    this.dropped = new Set();       // the streams open when the current gap began
    this.held = [];                 // frames v86 sent during the gap
    this.lastDroppedStreams = 0;    // for netNote + analytics after a redial
    // A probe says nothing until it knows: 'connecting' every 10 s would turn
    // a dead relay into a pill that flickers.
    if (!probe) this.onLink('connecting');
    this.dial();
  }

  dial() {
    const inner = new this.Native(this.url);
    inner.binaryType = this._binaryType;
    this.__inner = inner;
    inner.addEventListener('open', e => { if (inner === this.__inner) this.opened_(inner, e); });
    inner.addEventListener('message', e => {
      if (inner !== this.__inner) return;
      this.watch(e.data, true);
      this.dispatch('message', e);
    });
    inner.addEventListener('error', e => {
      if (inner !== this.__inner) return;
      if (this.ended) this.dispatch('error', e); else this.lastError = e;
    });
    inner.addEventListener('close', e => { if (inner === this.__inner) this.closed_(e); });
  }

  opened_(inner, e) {
    this.attempt = 0;
    this.lastError = null;
    if (this.probe) { this.probe = false; this.delays = RelaySocket.delays; }
    if (!this.opened) {
      this.opened = true;
      this.onLink('open');
      this.dispatch('open', e);
      return;
    }
    this.redials++;
    // Fail the streams the relay forgot before anything else moves, then let
    // through what the guest did while we were dialing.
    const dropped = this.dropped; this.dropped = new Set();
    this.lastDroppedStreams = dropped.size;
    for (const id of dropped) {
      this.streams.delete(id);
      this.dispatch('message', new MessageEvent('message', { data: RelaySocket.closeFrame(id, 3).buffer }));
    }
    const held = this.held; this.held = [];
    for (const frame of held) {
      if (!dropped.has(RelaySocket.streamId(frame))) inner.send(frame);
    }
    this.onLink('open');
  }

  closed_(e) {
    if (this.ended) { this.dispatch('close', e); return; }
    const delay = this.delays[this.attempt];
    if (delay === undefined) {
      this.ended = true;
      // v86's onclose only schedules its own redial and keeps its connection
      // table, so guest connections open at the drop would hang until a TCP
      // timeout. We know their ids: fail them now, then say the link died.
      for (const id of new Set([...this.dropped, ...this.streams])) {
        this.dispatch('message', new MessageEvent('message', { data: RelaySocket.closeFrame(id, 3).buffer }));
      }
      this.dropped = new Set(); this.streams.clear();
      this.onLink('dead');
      if (this.lastError) this.dispatch('error', this.lastError);
      this.dispatch('close', e);
      return;
    }
    // A socket that has never opened is still connecting, not reconnecting:
    // the desktop must not say the link was lost when there was none, nor
    // that open connections were dropped.
    if (this.attempt === 0 && this.opened) {
      this.dropped = new Set(this.streams);
      this.onLink('reconnecting');
    }
    this.attempt++;
    this.timer = setTimeout(() => { this.timer = null; this.dial(); }, delay);
  }

  // Between real sockets v86 has been told nothing, so this answers what v86
  // has been told: OPEN. Not for v86's sake — its wisps adapter never reads
  // readyState (send_packet calls wispws.send whatever the state, and it
  // redials from onclose alone) — but for whoever else asks, and it is
  // send() below, not this, that holds frames across the gap.
  get readyState() {
    if (this.opened && !this.ended) return 1;
    return this.__inner.readyState;
  }
  get bufferedAmount() {
    return this.__inner.bufferedAmount + this.held.reduce((n, f) => n + f.byteLength, 0);
  }
  get binaryType() { return this._binaryType; }
  set binaryType(v) { this._binaryType = v; this.__inner.binaryType = v; }
  get protocol() { return this.__inner.protocol; }
  get extensions() { return this.__inner.extensions; }

  send(data) {
    this.watch(data, false);
    const gap = this.opened && !this.ended && this.__inner.readyState !== 1;
    if (gap) this.held.push(data); else this.__inner.send(data);
  }

  close(code, reason) {
    if (this.ended) return;
    this.ended = true;
    clearTimeout(this.timer);
    this.held = [];
    // A dial timer was pending: nothing is open, so there is nothing to close
    // and no close event will come. Say so ourselves, as a real socket would.
    if (this.__inner.readyState === 3) { this.dispatch('close', { code: code || 1000, reason: reason || '', wasClean: true }); return; }
    this.__inner.close(code, reason);
  }

  addEventListener(type, fn) {
    if (!this.handlers[type]) throw new Error('RelaySocket: no such event: ' + type);
    this.handlers[type].add(fn);
  }
  removeEventListener(type, fn) {
    if (!this.handlers[type]) throw new Error('RelaySocket: no such event: ' + type);
    this.handlers[type].delete(fn);
  }
  dispatch(type, e) {
    const h = this['on' + type];
    if (typeof h === 'function') h.call(this, e);
    this.handlers[type].forEach(fn => fn.call(this, e));
  }

  // The host a relay URL names, as the URL parser sees it — the only thing
  // that decides whether a dial is the relay. v86 hands the string through
  // verbatim but for the scheme (register_ws: replace 'wisps://' → 'wss://'),
  // so 'wisps://VIBEOS.sh/api/wisp' is dialed as 'wss://VIBEOS.sh/…' while
  // new URL() lowercases; a substring match on the lowercased host missed it
  // and the guest got a native socket nobody watched. wisps: is not a special
  // scheme, so its host would come back verbatim too: everything is parsed as
  // https:. null for a string that is not a URL.
  static host(url) {
    try { return new URL(String(url).replace(/^(wisps?|wss?):/, 'https:')).host; } catch { return null; }
  }

  // WISP frames: byte 0 is the type, bytes 1-4 the stream id, little-endian.
  // 1 CONNECT, 2 DATA, 3 CONTINUE, 4 CLOSE.
  static streamId(frame) {
    const u8 = frame instanceof Uint8Array ? frame : new Uint8Array(frame);
    return u8.length >= 5 ? new DataView(u8.buffer, u8.byteOffset, u8.byteLength).getUint32(1, true) : null;
  }
  static closeFrame(id, reason) {
    const f = new Uint8Array(6);
    const v = new DataView(f.buffer);
    v.setUint8(0, 4); v.setUint32(1, id, true); v.setUint8(5, reason);
    return f;
  }
  watch(frame, incoming) {
    const u8 = frame instanceof Uint8Array ? frame : frame instanceof ArrayBuffer ? new Uint8Array(frame) : null;
    if (!u8 || u8.length < 5) return;
    const id = RelaySocket.streamId(u8);
    if (u8[0] === 1 && !incoming) this.streams.add(id);
    else if (u8[0] === 4) this.streams.delete(id);
  }
}

// How long a boot's disk download took (beads-tavc.13.7.1). BusyBox's cdrom is
// not async: v86 fetches the whole ISO before the CPU runs, so the download is
// inside vm_ready's seconds, and slow busybox boots (10 of 22 at >= 15 s, most
// in a visible tab) could not be told from a slow machine. Read from Resource
// Timing, no v86 hook. The buffer is raised from 250 because alpine's chunk
// fetches can fill it before a fallback boots busybox. Nothing for an image
// without a cdrom, or when the entry is not there: absent, never a guess.
try { performance.setResourceTimingBufferSize(2000); } catch {}
function isoTiming(image, since) {
  const url = image.config && image.config().cdrom && image.config().cdrom.url;
  if (!url) return {};
  const href = new URL(url, location.href).href;
  const e = performance.getEntriesByName(href).filter(x => x.startTime >= since).pop();
  if (!e || !e.responseEnd) return {};
  // A cache hit transfers nothing; a revalidated one (304) only its headers.
  return { iso_ms: Math.round(e.responseEnd - e.startTime), iso_cached: e.transferSize < e.encodedBodySize };
}

// A coarse device class for vm_ready (beads-tavc.13.7.6). Hexclave rows carry
// no user agent, so boot seconds could not be split by OS, and a slow-CPU tail
// could not be told from a slow-link one. Two values and nothing finer: no
// version, no browser, never the raw string. userAgentData when the browser
// has it (Chromium), else the UA; an iPad asking for the desktop site reads as
// mac, which is what it claims to be.
function uaClass() {
  const d = navigator.userAgentData, ua = navigator.userAgent || '';
  const p = ((d && d.platform) || '').toLowerCase();
  const os = /windows/.test(p) || /Windows/.test(ua) ? 'windows'
    : /android/.test(p) || /Android/.test(ua) ? 'android'
    : /chrome ?os/.test(p) || /CrOS/.test(ua) ? 'chromeos'
    : /iPhone|iPad|iPod/.test(ua) ? 'ios'
    : /mac/.test(p) || /Macintosh|Mac OS X/.test(ua) ? 'mac'
    : /linux/.test(p) || /Linux|X11/.test(ua) ? 'linux'
    : 'other';
  const mobile = d && typeof d.mobile === 'boolean' ? d.mobile : /Mobi|iPhone|iPod|Android.*Mobile/.test(ua);
  return { os, mobile };
}

// How long this page has spent hidden (beads-tavc.13). A background tab gets
// a sliver of the CPU, so a boot left behind another tab does not finish:
// measured on prod, an alpine boot hidden 2 s after load was not ready after
// 240 s and was ready 20 s after the tab came back. vm_ready carries the
// hidden time of its boot, and a page left mid-boot says how long it waited
// and how much of that it spent hidden, so the funnel can tell a starved
// boot from a bounce.
const Hidden = {
  ms: 0,
  since: document.visibilityState === 'hidden' ? performance.now() : null,
  total() { return Math.round(this.ms + (this.since === null ? 0 : performance.now() - this.since)); },
};
document.addEventListener('visibilitychange', () => {
  // Best effort: a close or reload hides the page first, and a sync may land
  // before it goes (beads-tavc.70.4).
  if (document.visibilityState === 'hidden' && Unkernel.on && VM.state === 'ready') Unkernel.flush();
  if (document.visibilityState === 'hidden') { if (Hidden.since === null) Hidden.since = performance.now(); }
  else if (Hidden.since !== null) { Hidden.ms += performance.now() - Hidden.since; Hidden.since = null; }
});
// The mark is for the page that set it: the one the person comes back to starts clean.
try { sessionStorage.removeItem('vibeos-left-for-signup'); } catch {}
window.addEventListener('pagehide', () => {
  if (VM.state !== 'booting') return;
  // signup: the person left through the connect card's sign-up, which throws
  // the boot away on purpose (beads-tavc.16.11); the boot A/B reads those apart.
  let signup = false;
  try { signup = sessionStorage.getItem('vibeos-left-for-signup') === '1'; } catch {}
  track('vm_left_booting', { ms: Date.now() - VM.bootStarted, hidden_ms: Hidden.total() - VM.bootHiddenFrom, ...(signup ? { signup: true } : {}) });
});

// The guest's written 256-byte blocks over a reply from v86's disk buffer,
// in place (see VM.overlayDiskWrites).
function overlayWrites(buf, offset, data) {
  if (!buf.block_cache_is_write.size) return;
  if (offset % 256 || data.length % 256) throw new Error(`disk read at ${offset}+${data.length} is not in 256-byte blocks`);
  const first = offset / 256, n = data.length / 256;
  for (let i = 0; i < n; i++) {
    if (buf.block_cache_is_write.has(first + i)) data.set(buf.block_cache.get(first + i), i * 256);
  }
}

/* ---- a second engine: unkernel (beads-tavc.66.2) -------------------------

   ?engine=unkernel boots unkernel (github.com/pithings/unkernel, Linux
   compiled to wasm, aarch64 user space) instead of v86. Off by default: a
   page without the parameter never imports it and nothing below runs.

   What it covers today: the boot, VM.exec / vm_exec (unkernel's exec on
   pipes, as root, stderr folded into stdout in order), VM.tty (a pty from
   unkernel's spawn, so the Terminal pane works), and the guest's network
   through OUR relay (VM.relay, the same setting v86 dials; never
   wisp.unkernel.dev). /mnt is a MemoryFs of the SDK's, mounted over 9p on
   vsock (beads-tavc.66.3): VM.readFile/writeFile/listFiles/onWrite read and
   write it host-side, and the guest's own writes come back through its
   onChange, so Sync, the guest CLI and SystemMirror run as on v86. The
   root file system persists in a data disk of the SDK's (IndexedDB,
   beads-tavc.66.4) instead of a v86 snapshot: rules below, at Unkernel.disk.
   No memory snapshot (with a 0.5 s boot it buys little). Not yet:
   read_desktop's VGA screen (it reads VM.emu, null here).

   The kernel (GPL-2.0) is served as its own file, unmodified, from
   UNKERNEL_ASSETS, with the SDK (MIT) beside it, exactly as the npm
   package and the GitHub release ship them (sha-256 equal, checked).
   UNKERNEL.source is the corresponding source of that exact build.
   ------------------------------------------------------------------------ */
const UNKERNEL_ASSETS = BASE + 'unkernel/';
const UNKERNEL = {
  version: '0.2.0-261121-e69adda',
  source: 'https://github.com/pithings/unkernel/tree/v0.2.0-261121-e69adda',
  memoryMiB: 256,
  routeWaitMs: 10000,
  // /mnt does not survive a reload here, so a guest write is flushed to the
  // workspace sooner than v86's 800 ms (whose snapshot keeps /mnt anyway).
  settleMs: 250,
  // The image's /etc/apk/repositories names main only (measured, 3.24), and
  // ffmpeg and most of what an agent installs live in community; the v86
  // Alpine has both. Added once: the root file system persists.
  // The saved disk only holds what the guest kernel has written back, and
  // Linux holds dirty pages ~30 s by default: a file written a second before a
  // reload came back missing or 0 bytes, for good (beads-tavc.70.4). Write back
  // every half second, and sync after every exec, before reload_os and on hide.
  writeback: 'echo 50 > /proc/sys/vm/dirty_writeback_centisecs && echo 50 > /proc/sys/vm/dirty_expire_centisecs',
  // One entry per distro image, each with its own saved disk and lock. A
  // disk name must not be a prefix of another's: Forget deletes every
  // "kwdisk:<name>-*" database.
  distros: {
    alpine: {
      file: 'alpine.erofs',
      setup: "f=/etc/apk/repositories; grep -q '/community$' $f || sed -n 's#/main$#/community#p' $f >> $f",
      diskName: 'vibeos-kwdata',      // IndexedDB "kwdisk:vibeos-kwdata-v1"
      diskLock: 'vibeos-unkernel-disk',
    },
    // Debian 13 from the same release (beads-tavc.66.12): only on a page that
    // asked for this engine by name, never the experiment's arm. Read lazily
    // with range requests, ~16 MB of its 72.6 MB to a shell. 72.6 MB does
    // not go in git: it lives on the image CDN under an immutable prefix
    // (sha256 d5894fa2…f5e8, the release's distros.json), and a container
    // points it at its own copy through image-bases.js, like DEBIAN_BASE.
    debian: {
      file: 'debian.erofs',
      url: window.__vibeosImageBases?.unkernelDebian ?? 'https://d3je35hqch090t.cloudfront.net/unkernel-debian-0.2.0-261121/debian.erofs',
      setup: null,
      diskName: 'vibeos-kwdebian',    // IndexedDB "kwdisk:vibeos-kwdebian-v1"
      diskLock: 'vibeos-unkernel-disk-debian',
    },
  },
};
const TTY_FLUSH_QUIET_MS = 200;
const Unkernel = {
  // ?engine= picks for this page; otherwise the engine experiment's arm
  // (none unless EngineArm.LIVE).
  asked: (() => { try { return new URLSearchParams(location.search).get('engine') === 'unkernel'; } catch { return false; } })(),
  on: (() => {
    let q = null;
    try { q = new URLSearchParams(location.search).get('engine'); } catch {}
    if (q === 'unkernel') return true;
    if (q === 'v86') return false;
    if (EngineArm.arm !== 'unkernel') return false;
    if (EngineArm.eligible) return true;
    EngineArm.fellBack = 'no-jspi';
    return false;
  })(),
  // The distro this page boots: debian when the page asked for unkernel by
  // name (?engine=unkernel) and Debian is the image (?image=debian, or the
  // one chosen in Settings); alpine otherwise, which is all the engine
  // experiment's arm ever boots. Decided once per page.
  get image() {
    if (this._image) return this._image;
    let q = null;
    try { q = new URLSearchParams(location.search).get('image'); } catch {}
    return this._image = this.asked && (q || VM.chosenImage) === 'debian' ? 'debian' : 'alpine';
  },
  get distro() { return UNKERNEL.distros[this.image]; },
  _image: null,
  mod: null,
  vm: null,
  arch: '',
  console: '',
  running: new Set(),
  fs: null,            // the MemoryFs at the guest's /mnt
  _mntOff: null,
  // The root file system's changes, decided once per boot and never after
  // (v86's VM.store rule): 'persistent' (this tab holds the lock and the
  // IndexedDB disk is attached), 'memory' (a copy of the saved disk, written
  // nowhere: another tab holds it), or 'none' (?safe=1 or a recovery boot:
  // a fresh system, the saved disk left alone). why says which.
  disk: { mode: 'none', why: '' },
  _diskLockRelease: null,
  // One tab writes the disk. The lock is held for the life of the page; a
  // second tab gets null and boots on a memory copy.
  async diskLock() {
    if (this._diskLockRelease) return true;
    if (!navigator.locks) return true;
    return new Promise(resolve => {
      navigator.locks.request(this.distro.diskLock, { ifAvailable: true }, lock => {
        if (!lock) { resolve(false); return; }
        resolve(true);
        return new Promise(release => { this._diskLockRelease = release; });
      }).catch(() => resolve(false));
    });
  },
  async decideDisk() {
    const b = window.__vibeosBoot || {};
    if (b.safe) return { mode: 'none', why: 'safe' };
    if (b.recovering) return { mode: 'none', why: 'recovering' };
    if (typeof indexedDB === 'undefined') return { mode: 'none', why: 'no IndexedDB' };
    return (await this.diskLock()) ? { mode: 'persistent', why: '' } : { mode: 'memory', why: 'another tab' };
  },
  diskSpec(disk) {
    if (disk.mode === 'none') return [];
    return [{ kind: 'data', template: 'bundled', name: this.distro.diskName, mode: disk.mode === 'persistent' ? 'persistent' : 'snapshot' }];
  },
  // The Machine tab's Forget: stop the machine, delete the saved disk, boot
  // fresh. Refused while another tab holds the disk (it would write it back).
  async forgetDisk(V) {
    if (this.disk.mode !== 'persistent') throw new Error('this tab does not hold the saved disk (' + (this.disk.why || this.disk.mode) + '), so it cannot forget it');
    await V.teardown();
    if (this._lastExit) await this._lastExit;
    const dbs = indexedDB.databases ? await indexedDB.databases() : [{ name: 'kwdisk:' + this.distro.diskName + '-v1' }];
    for (const db of dbs) {
      if (!db.name || !db.name.startsWith('kwdisk:' + this.distro.diskName + '-')) continue;
      await new Promise((res, rej) => { const r = indexedDB.deleteDatabase(db.name); r.onsuccess = res; r.onerror = () => rej(r.error); r.onblocked = () => rej(new Error('the saved disk is still open (' + db.name + ')')); });
    }
    await V.boot();
  },
  async available() {
    try { return (await fetch(UNKERNEL_ASSETS + 'web.mjs', { method: 'HEAD' })).ok; }
    catch { return false; }
  },
  wsUrl(relay) {
    if (!relay) return '';
    if (/^wisps:\/\//.test(relay)) return 'wss://' + relay.slice('wisps://'.length);
    if (/^wisp:\/\//.test(relay)) return 'ws://' + relay.slice('wisp://'.length);
    if (/^wss?:\/\//.test(relay)) return relay;
    throw new Error('the relay is not a wisp/wisps/ws/wss url: ' + relay);
  },
  async boot(V) {
    V.bootedImage = this.image;
    V.set('booting');
    V.bootStarted = Date.now();
    V.bootHiddenFrom = Hidden.total();
    V.store = null; V.restored = false; V.restoredFrom = null; V.keptSnapshot = false;
    V.ttyState = ''; V.ttyError = ''; V.ttyMs = 0; V.ttyRestore = '';
    V.net = ''; V.ip = ''; V.route = false; V.netError = ''; V._tty = {};
    const seq = ++V._bootSeq;
    let step = 'kernel';
    try {
      const mod = this.mod || (this.mod = await import(UNKERNEL_ASSETS + 'web.mjs'));
      const support = await mod.checkSupport();
      if (!support.ok) throw new Error('this browser cannot run unkernel: ' + (support.problems || []).join('; '));
      const relay = V.relay;
      V.bootedRelay = relay;
      const ws = this.wsUrl(relay);
      this.console = '';
      V.screen = document.createElement('pre');
      V.screen.className = 'vm-screen';
      V.screen.tabIndex = 0;
      V.screen.style.cssText = "background:#000;color:var(--titletext);height:100%;overflow:auto;margin:0;padding:6px;font:13px/1.2 'JetBrains Mono',monospace;white-space:pre-wrap;outline:none";
      if (ws) V.net = 'connecting';
      this.fs = new mod.MemoryFs();
      step = 'disk';
      this.disk = await this.decideDisk();
      step = 'kernel';
      const kernel = await mod.createKernel({
        distro: this.distro.url || UNKERNEL_ASSETS + this.distro.file,
        memoryMiB: UNKERNEL.memoryMiB,
        mounts: { '/mnt': this.fs },
        disks: this.diskSpec(this.disk),
        ...(ws ? { net: mod.wispBackend([ws]) } : {}),
      });
      if (seq !== V._bootSeq) { try { kernel.stop(); } catch {} return; }
      this.vm = kernel;
      const text = new TextDecoder();
      kernel.onOutput(bytes => {
        this.console = (this.console + text.decode(bytes, { stream: true })).slice(-65536);
        if (V.screen) { V.screen.textContent = this.console; V.screen.scrollTop = V.screen.scrollHeight; }
      });
      kernel.exited.then(r => {
        if (this.vm !== kernel) return;
        this.vm = null;
        V.set('failed', `the unkernel guest ended (${r.kind}${r.reason ? ': ' + r.reason : ''}, code ${r.code})`);
      }, e => { if (this.vm === kernel) { this.vm = null; V.set('failed', 'the unkernel guest crashed: ' + e.message); } });
      // exec waits for the guest's own session server, so its answer is the
      // machine answering, not the kernel loading.
      step = 'probe';
      const probe = await kernel.exec('uname', ['-m'], { user: 'root' });
      if (probe.exitCode !== 0) throw new Error('uname -m in the guest exited ' + probe.exitCode + ': ' + probe.stderr.trim());
      this.arch = probe.stdout.trim();
      const wb = await kernel.exec('sh', ['-c', UNKERNEL.writeback], { user: 'root' });
      if (wb.exitCode !== 0) console.warn('unkernel: could not shorten the disk writeback:', wb.stderr.trim());
      if (this.distro.setup) {
        const setup = await kernel.exec('sh', ['-c', this.distro.setup], { user: 'root' });
        if (setup.exitCode !== 0) console.warn('unkernel: the ' + this.image + ' setup line exited ' + setup.exitCode + ':', setup.stderr.trim());
      }
      if (ws) await this.waitRoute(V, kernel);
      // /mnt is the workspace's copy before the machine is 'ready': an agent's
      // first `ls /mnt` used to find it empty for the seconds the first
      // Sync.auto took (beads-tavc.66.7). Host writes, so nothing echoes.
      step = 'mnt';
      await this.fillMnt();
      V.hookWrites();
      V.ttyState = 'ready';
      V.ttyMs = 0;
      V.bootMs = Date.now() - V.bootStarted;
      V.bootSeconds = V.bootMs / 1000;
      V.set('ready');
      // v86's boot sends this; unkernel's did not, and the engine experiment's
      // guardrail (beads-tavc.70) is vm_ready per app_open in the unkernel arm.
      track('vm_ready', { seconds: Math.round(V.bootSeconds), image: V.bootedImage, restored: V.restored, hidden_ms: Hidden.total() - V.bootHiddenFrom, ...uaClass() });
    } catch (e) {
      if (seq !== V._bootSeq) return;
      console.error('unkernel boot failed:', e);
      track('vm_failed', { image: V.bootedImage, seconds: Math.round((Date.now() - V.bootStarted) / 1000), reason: bootFailure(e, step), engine: 'unkernel', ...uaClass() });
      if (V.net === 'connecting') V.net = 'no lease';
      V.set('failed', e.message);
    }
  },
  // The guest asks for its lease on its own; the default route is what says
  // it can reach anything. Bounded: a missing route is the pill's 'no lease'
  // with the reason, never a failed machine.
  async waitRoute(V, kernel) {
    const t0 = Date.now();
    for (;;) {
      const r = await kernel.exec('sh', ['-c', "ip -4 route show default 2>/dev/null | head -1; ip -4 -o addr show 2>/dev/null | grep -v ' lo ' | head -1"], { user: 'root' });
      const [route, addr] = r.stdout.split('\n');
      if (route && route.trim()) {
        V.route = true;
        V.ip = ((addr || '').match(/inet ([0-9.]+)/) || [])[1] || '';
        V.leased = true; V.net = 'connected'; V.link = 'open';
        return;
      }
      if (Date.now() - t0 > UNKERNEL.routeWaitMs) {
        V.net = 'no lease';
        V.netError = `no default route in the unkernel guest after ${UNKERNEL.routeWaitMs / 1000}s`;
        return;
      }
      await new Promise(res => setTimeout(res, 500));
    }
  },
  stop() {
    const kernel = this.vm;
    this.vm = null;
    if (this._mntOff) { this._mntOff(); this._mntOff = null; }
    this.fs = null;
    for (const ac of this.running) { try { ac.abort(); } catch {} }
    this.running.clear();
    if (kernel) {
      try { kernel.stop(); } catch {}
      // The instance closes the disks it built at exit; Forget waits for it.
      this._lastExit = Promise.race([kernel.exited.catch(() => {}), new Promise(r => setTimeout(r, 5000))]);
    }
  },
  _lastExit: null,
  async exec(V, cmd, timeoutMs) {
    if (V.state !== 'ready' || !this.vm) throw new Error('Linux is not running yet.');
    const ac = new AbortController();
    ac.why = 'timeout';
    this.running.add(ac);
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    try {
      // `exec 2>&1` first: one stream in the order the program wrote it, as
      // the serial line gives v86's exec.
      const r = await this.vm.exec('sh', ['-c', 'exec 2>&1\n' + cmd], { user: 'root', signal: ac.signal });
      await this.flush();
      return r.stdout.replace(/\r?\n$/, '');
    } catch (e) {
      if (ac.signal.aborted) {
        const err = new Error(ac.why === 'interrupt'
          ? `interrupted: ${cmd} — Ctrl-C on the machine's shell`
          : `timed out after ${timeoutMs / 1000}s: ${cmd} — the command was killed`);
        err.interrupted = ac.why === 'interrupt';
        throw err;
      }
      throw e;
    } finally {
      clearTimeout(timer);
      this.running.delete(ac);
    }
  },
  interrupt() {
    for (const ac of this.running) { ac.why = 'interrupt'; ac.abort(); }
  },
  // A guest `sync`: what the guest wrote before the call is on the saved disk
  // when it answers. Never throws: a failed flush is the writeback's to catch
  // up, and must not fail the command it follows.
  // A call while a sync runs gets the NEXT one, not the running one: that
  // sync may have started before this caller's writes (the tty's quiet timer
  // fires mid-command when a dd is silent for 200 ms), and joining it left
  // the last writes to the writeback, lost on a reload 1-2 s later about one
  // run in four (beads-tavc.70.7). Every call during a run shares that one
  // trailing sync, so a burst costs two syncs at most.
  _flushing: null,
  _flushNext: null,
  flush() {
    if (!this.vm) return Promise.resolve(false);
    if (!this._flushing) return this._startFlush();
    if (!this._flushNext) this._flushNext = this._flushing.then(() => { this._flushNext = null; return this._startFlush(); });
    return this._flushNext;
  },
  _startFlush() {
    if (!this.vm) return Promise.resolve(false);
    const vm = this.vm;
    this.flushes = (this.flushes || 0) + 1;
    this._flushing = vm.exec('sync', [], { user: 'root' })
      .then(r => r.exitCode === 0, e => { console.warn('unkernel: sync failed:', e.message); return false; })
      .finally(() => { this._flushing = null; });
    return this._flushing;
  },
  async fillMnt() {
    if (typeof Workspace === 'undefined' || !Workspace.open || !this.fs) return;
    for (const f of await Workspace.listAll()) {
      if (!f.mirrored) continue;
      try { this.fs.writeFile(this.mntPath(f.name), await Workspace.readAny(f.name)); }
      catch (e) { window.__vibeosErrors?.note?.('unkernel: /mnt/' + f.name + ' could not be filled from the workspace: ' + e.message, 'sync'); }
    }
  },
  // /mnt, host side. Paths are relative to the mount, as v86's 9p takes them.
  mntPath(path) {
    const p = '/' + String(path).replace(/^\/+/, '');
    if (p.split('/').some(seg => seg === '..')) throw new Error('not a /mnt path: ' + path);
    return p;
  },
  readFile(path) {
    if (!this.fs) throw new Error('the VM is not running');
    const p = this.mntPath(path);
    const st = this.fs.stat(p);
    if (!st || st.type !== 'file') throw new Error('File not found: ' + path);
    return this.fs.readFile(p);
  },
  writeFile(path, bytes) {
    if (!this.fs) throw new Error('the VM is not running');
    this.fs.writeFile(this.mntPath(path), bytes);
  },
  // The same shape as v86's GetRecursiveList: {parentid, name, type}, where
  // parentid 0 is the mount root. Dotfiles are left out there too.
  listFiles() {
    if (!this.fs) return null;
    const out = [];
    let next = 1;
    const walk = (dir, parentid) => {
      for (const name of this.fs.list(dir)) {
        if (/^\./.test(name)) continue;
        const path = (dir === '/' ? '' : dir) + '/' + name;
        const st = this.fs.stat(path);
        if (!st) continue;
        const type = st.type;   // 'file' | 'dir' | 'symlink', the names inodeType gives
        out.push({ parentid, name, type });
        if (type === 'dir') walk(path, next++);
      }
    };
    walk('/', 0);
    return out;
  },
  hookWrites(V) {
    if (!this.fs || this._mntOff) return;
    // Only the guest's changes arrive here; the host's own writes do not.
    this._mntOff = this.fs.onChange(c => {
      const rootName = p => { const m = /^\/([^/]+)$/.exec(p || ''); return m ? m[1] : null; };
      // MemoryFs reports the guest's changes only, never the host's, so
      // VM.suppress (set for a host write in flight) must not drop them:
      // during the boot's SystemMirror populate it swallowed real guest writes,
      // which then had no flush and no leave-page warning.
      V._guestWrote(rootName(c.type === 'rename' ? c.to : c.path), true);
    });
  },
  // The same handle VM.tty gives on v86, over a pty of unkernel's own: one
  // holder per port, write/onData/resize/close. The shell is spawned on
  // attach; bytes typed before it is up are kept and sent in order.
  tty(V, port, holder) {
    if (!this.vm) throw new Error('Linux is not running yet.');
    const t = V._tty[port] || (V._tty[port] = { holder: null });
    if (t.holder) throw new Error(`ttyS${port} is held by ${t.holder}; close that window first`);
    t.holder = holder;
    const listeners = new Set();
    const queued = [];
    let pty = null, closed = false, size = { cols: 80, rows: 24 }, quiet = 0;
    const open = () => { if (closed) throw new Error(`this tty handle is closed (${holder})`); };
    const say = s => { const b = new TextEncoder().encode(s); listeners.forEach(fn => { try { fn(b); } catch {} }); };
    this.vm.spawn(undefined, undefined, { user: 'root', term: 'xterm', cols: size.cols, rows: size.rows }).then(async p => {
      if (closed) { p.close().catch(() => {}); return; }
      pty = p;
      if (size.cols !== 80 || size.rows !== 24) p.resize(size.cols, size.rows);
      for (const d of queued.splice(0)) await p.write(d);
      const reader = p.output.getReader();
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        listeners.forEach(fn => { try { fn(value); } catch {} });
        // A command typed in the Terminal is not an exec, so nothing syncs
        // after it: sync once the line goes quiet (beads-tavc.70.4).
        clearTimeout(quiet);
        quiet = setTimeout(() => this.flush(), TTY_FLUSH_QUIET_MS);
      }
      const end = await p.ended.catch(e => ({ type: 'error', message: e.message }));
      if (!closed) say(`\r\n[the shell ended: ${end.type}${end.code !== undefined ? ' ' + end.code : ''}${end.message ? ' ' + end.message : ''}; close this window and open it again]\r\n`);
    }, e => { if (!closed) say(`\r\n[could not start a shell in the unkernel guest: ${e.message}]\r\n`); });
    return {
      port, holder,
      write: data => { open(); if (pty) pty.write(data).catch(() => {}); else queued.push(data); },
      onData: fn => {
        open();
        if (typeof fn !== 'function') throw new Error('tty.onData takes a function');
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
      resize: (cols, rows) => {
        open();
        if (!Number.isInteger(cols) || !Number.isInteger(rows) || cols < 2 || rows < 2) throw new Error(`tty.resize: cols and rows must be integers >= 2, got ${cols}x${rows}`);
        size = { cols, rows };
        if (pty) pty.resize(cols, rows);
      },
      close: () => {
        if (closed) return;
        closed = true;
        listeners.clear();
        clearTimeout(quiet);
        this.flush();
        if (pty) pty.close().catch(() => {});
        if (t.holder === holder) t.holder = null;
        V.emit();
      },
    };
  },
};

const VM = {
  state: 'off',
  engine: Unkernel.on ? 'unkernel' : 'v86',   // ?engine=unkernel, per page (beads-tavc.66.2)
  net: '',                 // '' = no relay, 'connecting' (lease or relay dial pending), 'no lease', then the link: connected | reconnecting | disconnected | unwatched
  ip: '',                  // the guest's lease, once it has one
  route: false,            // the guest has a default route; an address without one reaches nothing
  netError: '',            // why the last lease attempt did not end with an address and a route
  leased: false,           // dhcp has answered, one way or the other; net follows the link from here
  link: '',                // what the relay socket reports: connecting | open | reconnecting | dead
  linkWasOpen: false,      // the relay has been open at least once this boot; 'reconnected' means something only then
  netNote: '',             // shown next to the state once a redial has happened
  relaySocket: null,       // the RelaySocket v86 holds; .__inner is the native socket of the moment
  bootedRelay: '',         // the relay URL this boot gave v86; the setting can change under a running machine
  // Networking is on by default now. An absent setting means "use the default
  // relay"; the explicit string 'off' is how someone turns it off, so that is
  // distinguishable from never having chosen.
  // What a self-contained container declared for the GUEST's network
  // (image-bases.js, written by the Dockerfile). Origin-relative so it follows
  // the published port; an absolute wisp/wisps URL is accepted for an operator
  // terminating TLS somewhere the page cannot infer.
  //
  // Returns '' for "nothing declared" and null for "declared but unusable" —
  // the caller must tell those apart, because a broken declaration in a
  // container must FAIL CLOSED (no network) rather than quietly behave like
  // the hosted page and send the guest's traffic to vibeos.sh, which is the
  // one thing running the image is meant to prevent.
  containerNet() {
    const v = typeof window !== 'undefined' ? window.__vibeosNetDefault : '';
    if (!v) return '';
    if (typeof v !== 'string') { console.error('vibeOS: __vibeosNetDefault is not a string (' + JSON.stringify(v) + '); refusing to fall back to the hosted relay'); return null; }
    if (v.startsWith('/')) {
      // v86 selects the WISP adapter (with DHCP) by scheme and rewrites it to
      // ws/wss itself. Measured in the vendored libv86.js, not assumed.
      return (location.protocol === 'https:' ? 'wisps://' : 'wisp://') + location.host + v;
    }
    if (/^wisps?:\/\//.test(v)) return v;
    console.error('vibeOS: __vibeosNetDefault is neither an origin-relative path nor a wisp/wisps URL (' + JSON.stringify(v) + '); refusing to fall back to the hosted relay');
    return null;
  },
  get relay() {
    let stored = null;
    try { stored = localStorage.getItem('vibeos-net'); } catch {}
    // 'off' is a person deliberately switching networking off, and outranks
    // everything: a container declaration must not switch it back on.
    if (stored === 'off') return '';
    // A container's declaration outranks a STORED url. The stored value is
    // something a previous session left in this profile, and a self-hosted box
    // exists so the guest's traffic does not leave it — letting stale
    // localStorage route it through vibeos.sh is a migration nobody chose.
    const container = this.containerNet();
    if (container === null) return '';   // declared and broken: no network, never ours
    if (container) return container;
    return stored || NET_DEFAULT;
  },
  setRelay(url) {
    try { localStorage.setItem('vibeos-net', url || 'off'); } catch {}
  },
  // Which Linux boots. Persisted like the relay; takes effect on restart.
  get image() {
    const chosen = this.chosenImage;
    return chosen || 'alpine';
  },
  // The image someone picked in Settings, or null for the default. The default
  // may fall back when it cannot boot; a choice never silently does.
  get chosenImage() {
    let stored = null;
    try { stored = localStorage.getItem('vibeos-image'); } catch {}
    return IMAGES[stored] ? stored : null;
  },
  setImage(id) {
    if (!IMAGES[id]) throw new Error('unknown image: ' + id);
    try { localStorage.setItem('vibeos-image', id); } catch {}
  },            // off | unavailable | booting | ready | failed
  emu: null,
  screen: null,            // created once, moved between windows
  serial: '',
  seq: 0,
  listeners: new Set(),

  on(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); },
  // No paintVM() here any more: the machine announces its state and does not
  // know a DOM exists. The menu-bar painter subscribes like any other listener.
  // Listeners get (state, transition): emit() is a repaint — the lease, a
  // snapshot — and only set() to a different state is a transition. A boot
  // used to announce 'ready' three times (set, set again, emit after the
  // lease), and every listener that did work on 'ready' — the guest CLI
  // install, the first sync — did it three times, queuing execs ahead of the
  // lease and in the window where a kernel line can land inside one.
  emit(transition = false) { this.listeners.forEach(fn => { try { fn(this.state, transition); } catch {} }); },
  set(state, detail) {
    const changed = state !== this.state;
    this.state = state; this.detail = detail || '';
    this.emit(changed);
  },

  // How long the current image may take to boot — the ceiling for waiting on
  // 'ready' (vm_exec during boot). Falls back to a conservative 120 s.
  bootBudgetMs() { return (IMAGES[this.image] && IMAGES[this.image].bootTimeoutMs) || 120000; },

  // Resolve once the machine reaches a terminal state (ready, or the no-point-
  // waiting ones failed/unavailable) or `ms` elapses. Returns the state reached,
  // or null on timeout. Lets a caller wait out a boot instead of refusing.
  waitForReady(ms) {
    if (this.state === 'ready' || this.state === 'failed' || this.state === 'unavailable') return Promise.resolve(this.state);
    return new Promise(resolve => {
      let timer = null;
      const off = this.on(state => {
        if (state === 'ready' || state === 'failed' || state === 'unavailable') { if (timer) clearTimeout(timer); off(); resolve(state); }
      });
      timer = setTimeout(() => { off(); resolve(null); }, ms);
    });
  },

  // Start the machine if it is idle. A desktop boots on load (boot.js), so this
  // is a safety net for an odd path (e.g. a direct vm_exec before/without that).
  ensureBoot() { if (this.state === 'off') this.boot().catch(() => {}); },

  // false when v86's files are not served here (a 404: 'unavailable', by
  // design); throws when the request failed or did not answer in
  // PROBE_MS. That one is a boot failure with an event, not 'unavailable':
  // a HEAD here with no timeout hung a fallback that never said so
  // (beads-tavc.13.7.3).
  async available() {
    if (Unkernel.on) return Unkernel.available();
    return (await fetch(V86_ASSETS + 'libv86.js', { method: 'HEAD', signal: AbortSignal.timeout(PROBE_MS) })).ok;
  },

  // Every boot ends in ready, failed or a fallback, and says which
  // (beads-tavc.13.7.3). Before this, only coldBoot had a clock: a fetch or
  // a storage call that never answered before it left the page booting, or
  // 'off', with no event. The watchdog bounds each step before coldBoot at
  // the image's bootTimeoutMs, and coldBoot restarts it, so the cold boot
  // keeps its whole budget as before. Visible time only: a hidden tab stalls
  // v86 (beads-tavc.13), and a boot left in a background tab is not sent
  // into a fallback for that; it carries on when the tab comes back.
  watchdog(image) {
    let t0 = 0, h0 = 0, timer = 0;
    const restart = () => { t0 = Date.now(); h0 = Hidden.total(); };
    const over = () => (Date.now() - t0) - (Hidden.total() - h0) > image.bootTimeoutMs;
    restart();
    let what = 'the boot';
    const expired = new Promise((_, rej) => {
      timer = setInterval(() => {
        if (!over()) return;
        clearInterval(timer);
        rej(Object.assign(new Error(`${what} did not finish within ${image.bootTimeoutMs / 1000} s`), { fallbackReason: 'timeout' }));
      }, 500);
    });
    expired.catch(() => {});
    return {
      restart, over,
      within(promise, step) { what = step; return Promise.race([promise, expired]); },
      stop() { clearInterval(timer); },
    };
  },

  // v86 owns the relay WebSocket internally and exposes no event for it, so
  // the constructor is wrapped: a dial to the relay's host gets a RelaySocket,
  // which redials under v86 and reports the link here; everything else gets
  // the native socket. Wrapped once per page — a restart used to reset the
  // flag and wrap the wrapper — and the host is read per dial from the URL
  // this boot gave v86, not the setting: that can be edited while the machine
  // runs, and v86 dials what it was given. Hosts are compared parsed and
  // equal, not by substring of the lowercased setting in the verbatim dial —
  // 'wisps://VIBEOS.sh/api/wisp' got a native socket that way.
  watchRelay() {
    if (window.__wsWrapped) return;
    window.__wsWrapped = true;
    const Native = window.WebSocket;
    const self = this;
    window.WebSocket = function (url, protocols) {
      const host = self.bootedRelay && RelaySocket.host(self.bootedRelay);
      if (!host || RelaySocket.host(url) !== host || protocols !== undefined) {
        return protocols === undefined ? new Native(url) : new Native(url, protocols);
      }
      self.relaySocket = new RelaySocket(String(url), Native, {
        probe: self.link === 'dead',
        onLink: link => self.setLink(link),
      });
      return self.relaySocket;
    };
    window.WebSocket.prototype = Native.prototype;
    Object.assign(window.WebSocket, Native);
  },

  setLink(link) {
    const was = this.link;
    this.link = link;
    // Only a link that was open has connections to drop: a first dial that
    // failed and then opened is a connection, not a reconnection.
    if (link === 'open' && this.linkWasOpen && (was === 'reconnecting' || was === 'dead')) {
      const n = this.relaySocket && this.relaySocket.lastDroppedStreams != null
        ? this.relaySocket.lastDroppedStreams : null;
      this.netNote = 'reconnected; open connections were dropped'
        + (n != null ? ' (' + n + ' stream' + (n === 1 ? '' : 's') + ')' : '');
      try { track('vm_wisp_redial', { streams: n != null ? String(n) : '' }); } catch {}
    }
    if (link === 'open') this.linkWasOpen = true;
    this.syncNet();
  },

  // net is what the pill and the Network pane show. Boot owns it until dhcp
  // has answered; from then on it follows the link. The link comes first: a
  // dead relay is 'disconnected' whether or not the guest holds a lease (v86
  // answers DHCP itself, so a lease says nothing about the relay), and 'no
  // lease' is only for a relay that is up with nothing to route to.
  //
  // No link at all means v86 dialed a socket the wrapper did not claim. That
  // was a throw here, which landed in boot()'s try after set('ready') and
  // flipped a running, networked machine to 'failed' — with the emulator still
  // running and boot()'s guard ready to build a second one over it. It is a
  // state now: the guest may well have the internet, and nothing here will
  // notice when it loses it.
  syncNet() {
    if (this.state !== 'ready' || !this.leased) return;
    const byLink = { connecting: 'connecting', reconnecting: 'reconnecting', dead: 'disconnected' };
    if (byLink[this.link]) this.net = byLink[this.link];
    else if (this.link === 'open') this.net = this.ip && this.route ? 'connected' : 'no lease';
    else if (this.link === '') {
      this.net = 'unwatched';
      console.error(new Error('relay ' + JSON.stringify(this.bootedRelay) + ' is configured but v86 dialed no socket the wrapper claimed; the link cannot be watched'));
    }
    else throw new Error('unknown relay link state: ' + JSON.stringify(this.link));
    this.emit();
  },

  // Five redials have failed, or the image is being switched: the machine has
  // to come back. Apps survive because they are files on disk; VM state does
  // not.
  async teardown() {
    // v86's network adapter arms a 10 s redial in onclose (register_ws) that
    // destroy() never clears, and destroy() is async. Left alone, the dead
    // emulator kept dialing through the wrapper and the desktop showed the
    // zombie's link instead of the new guest's. Measured: two open relay
    // sockets after a restart. discard() disarms it before tearing down.
    // The machine is 'off' the moment it is detached, not once destroy() has
    // finished: destroy waits for the CPU loop (up to 5 s for a wedged one),
    // and a retry clicked in that window read 'ready' from the machine it
    // had just torn down. The wait stays: the next boot must not build a
    // second emulator over one that is still stopping.
    const destroyed = this.discard();
    this.screen = null; this.serial = '';
    this.net = ''; this.ip = ''; this.route = false; this.netError = ''; this.leased = false; this.link = ''; this.linkWasOpen = false; this.netNote = '';
    this.relaySocket = null; this.bootedRelay = '';
    window.__v86loaded = null;
    this.set('off');
    await destroyed;
  },
  // No image named while the default's fallback is running: reboot the
  // BusyBox that works, not the Alpine that just failed — retryFallback is
  // the one path that retries it. A choice made in Settings still wins.
  async restart(imageId) {
    const stayOnFallback = !imageId && !!this.fallback && !this.chosenImage;
    const id = stayOnFallback ? this.bootedImage : (imageId || this.image);
    await this.teardown();
    if (!stayOnFallback) this.fallback = null;
    await this.boot(id);
  },
  // The Machine pane's "retry Alpine" after a fallback. Not setImage: the
  // person did not choose Alpine, the default is still the default.
  retryFallback() {
    if (!this.fallback) throw new Error('nothing fell back');
    return this.restart(this.fallback.from);
  },

  // destroy() waits for the CPU loop to notice it should stop; a machine that
  // is wedged never gets there, and a restart must not hang on it.
  async discard() {
    if (Unkernel.on) Unkernel.stop();
    const emu = this.emu;
    this.emu = null;
    if (!emu) return;
    // The adapter's onclose arms a 10 s setTimeout(register_ws) that destroy()
    // never clears; a discarded machine kept dialing through the wrapper.
    try { if (emu.network_adapter) emu.network_adapter.register_ws = () => {}; } catch {}
    // And the RelaySocket that machine dialed: closed, it neither redials nor
    // reports a link, so a machine discarded after a failed restore cannot
    // paint 'reconnecting' over the cold boot's socket.
    const rs = this.relaySocket; this.relaySocket = null;
    try { if (rs) rs.close(); } catch {}
    try { emu.stop(); } catch {}
    try { await Promise.race([emu.destroy(), new Promise(r => setTimeout(r, 5000))]); } catch {}
  },

  // Snapshot bookkeeping, all per boot: where the boot looked, whether this
  // machine came from a snapshot and how old it was, why a restore was
  // refused, what the last snapshot did.
  store: null,          // {root, where, private} the boot consulted; the only store this boot writes
  storeError: '',       // why store is null
  restored: false,
  restoredFrom: null,   // {savedAt} of the snapshot this machine came from
  bootedBuild: null,    // the build running (IMAGES[].build, or an earlier one restored)
  keptSnapshot: false,  // the boot found a snapshot and left it alone (?safe=1, recovering, another build): nothing this boot may write over it
  keptWhy: '',
  restoreError: '',
  snapshotInfo: null,   // {image, bytes, rawBytes, savedAt, where, reason, ms}
  snapshotError: '',
  AUTO_SNAPSHOT_MS: 10000,
  _written: new Set(),  // /mnt names the guest, or an app save, wrote this boot

  // The guest keyboard follows the Console screen's focus (see construct).
  syncKeyboard() {
    if (!this.emu || !this.emu.keyboard_adapter) return;
    this.emu.keyboard_set_status(!!this.screen && this.screen === document.activeElement);
  },

  // A file the guest wrote read back as the image's (beads-tavc.28). v86's
  // part-file disk — alpine and debian, `use_parts` with fixed 128 KB zstd
  // chunks — keeps the guest's writes in its block cache, but a read whose
  // chunk is not wholly cached fetches the chunk, copies it into the reply,
  // and only then lays the written blocks over the fetched copy
  // (AsyncXHRPartfileBuffer.get: `blocks.set(block)` before
  // `handle_read(…, block)`). So a read that spans a block the guest wrote
  // and one never fetched handed the guest the image's bytes for the written
  // one. Measured on a cold alpine boot: of the 4 written blocks in a chunk
  // the cache held only in part, 3 came back stale. A restore makes it
  // common, since set_state keeps the written blocks and drops every read,
  // and a stale metadata block the guest writes back is permanent: a
  // directory became a regular file with the image's mtime. Here every read
  // gets the written blocks laid over it, whatever path v86 took.
  // `diskOverlay` says whether that hook is on: 'on', 'none' (no part-file
  // disk on this image) or 'missing' (one is, but not in the shape this
  // knows: an upgraded v86).
  diskOverlay: '',
  overlayDiskWrites(image) {
    const ide = this.emu && this.emu.v86 && this.emu.v86.cpu && this.emu.v86.cpu.devices.ide;
    const streamed = !!(image.config().hda || {}).use_parts;
    let hooked = 0;
    for (const channel of ide ? [ide.primary, ide.secondary] : []) {
      for (const dev of channel ? [channel.master, channel.slave] : []) {
        const buf = dev && dev.buffer;
        if (!buf || !buf.fixed_chunk_size) continue;
        if (buf.__overlay) { hooked++; continue; }
        if (!(buf.block_cache instanceof Map) || !(buf.block_cache_is_write instanceof Set) || typeof buf.get !== 'function') continue;
        const get = buf.get;
        buf.get = function (offset, length, done, opts) {
          return get.call(this, offset, length, data => { overlayWrites(this, offset, data); done(data); }, opts);
        };
        buf.__overlay = true;
        hooked++;
      }
    }
    this.diskOverlay = hooked ? 'on' : streamed ? 'missing' : 'none';
    if (this.diskOverlay === 'missing') console.warn('vibeOS: the streamed disk has no write overlay; files the guest writes may read back as the image\'s (beads-tavc.28)');
  },

  construct(image, autostart, config = image.config) {
    this.emu = new V86({
      wasm_path: V86_ASSETS + 'v86.wasm',
      memory_size: image.memoryMB * 1024 * 1024,
      vga_memory_size: 2 * 1024 * 1024,
      bios:     { url: V86_ASSETS + 'seabios.bin' },
      vga_bios: { url: V86_ASSETS + 'vgabios.bin' },
      ...config(),
      ...(this.bootedRelay ? { net_device: { type: 'ne2k', relay_url: this.bootedRelay } } : {}),
      filesystem: {},        // the 9p mount at /mnt — the file bridge
      uart1: true,           // ttyS1: the tty apps and the Terminal attach to (VM.tty)
      screen_container: this.screen,
      autostart,
      disable_speaker: true,
    });
    window.__v86 = this.emu;
    // v86's keyboard adapter listens on window and preventDefaults every
    // keydown whose target is not an input or textarea, sending it to the
    // guest — measured with the machine up: Cmd+C over a selection in the
    // chat log (focus on body) copied nothing and the keydown came back
    // defaultPrevented; with libv86 aborted the same copy worked. The guest
    // keyboard is the Console screen's: on while that screen has focus
    // (a click focuses it), off everywhere else.
    // v86 creates the adapter in its async continue_init (after the wasm
    // loads), so a keyboard_set_status right here finds no adapter and is
    // a no-op — measured: emu_enabled true after ready. It is applied on
    // the events that follow that init, and on every focus change.
    for (const ev of ['emulator-ready', 'emulator-loaded']) this.emu.add_listener(ev, () => this.syncKeyboard());
    // Before the cpu runs (autostart follows this event) and before a
    // restore_state, so no read ever goes out without it.
    this.emu.add_listener('emulator-loaded', () => this.overlayDiskWrites(image));
    this.emu.add_listener('serial0-output-byte', b => {
      this.serial += String.fromCharCode(b);
      // Not while an exec is reading: its `from` is an index into this
      // string, and a trim under it either cut the output silently (350 KB
      // came back as its last 150 KB) or left `from` past the end, so the
      // exec never saw its mark and timed out.
      if (this._execFrom === null && this.serial.length > 200000) this.serial = this.serial.slice(-100000);
    });
    this._tty = {};
    for (const port of TTY_PORTS) {
      this._tty[port] = { tail: '', chunk: [], listeners: new Set(), holder: null, pendingResize: null, flush: 0, resizeTimer: 0 };
      this.emu.add_listener(`serial${port}-output-byte`, b => this._ttyByte(port, b));
    }
  },

  // Cold: run the kernel and wait for the shell prompt on the serial console.
  async coldBoot(image, watch) {
    watch.restart();
    this.construct(image, true);
    let ran = 0, last = 0;
    const measure = () => {
      let now = last;
      try { now = this.emu.get_instruction_counter() >>> 0; } catch {}
      ran += (now - last) >>> 0; last = now;
      this.setProgress({ image: image.id, ran, percent: image.bootInstructions ? Math.min(99, Math.floor(ran / image.bootInstructions * 100)) : null });
    };
    measure();
    try {
      await new Promise((res, rej) => {
        const tick = setInterval(() => {
          if (/~[%#$] $/.test(this.serial) || /~[%#$] /.test(this.serial.slice(-40))) {
            clearInterval(tick); res();
          } else if (watch.over()) {
            clearInterval(tick); rej(Object.assign(new Error('the VM never reached a shell prompt'), { fallbackReason: 'timeout' }));
          } else measure();
        }, 500);
      });
    } finally { this.setProgress(null); }
  },

  // How far a cold boot is, from the guest's own work: the instructions it
  // has run against what that image's boot runs to the prompt
  // (IMAGES[].bootInstructions — deterministic to 0.3% over three alpine
  // boots). Not the chunk downloads: the boot.txt prefetch lands every chunk
  // in 1-2 s and the boot is CPU-bound after that, so a download bar would
  // read 100% at 2 s and then sit. Capped at 99 until the prompt; null for an
  // image with no measured total — never a guessed one. 0 while the
  // kernel and initrd download, before the CPU runs. v86's counter is 32-bit
  // (debian wraps it twice), hence the deltas. null outside a cold boot — a
  // restore is 0.3-5 s and has no measure. Its own listeners, not VM.on: the
  // state listeners do work on every emit, and this ticks twice a second.
  progress: null,
  progressListeners: new Set(),
  onProgress(fn) { this.progressListeners.add(fn); return () => this.progressListeners.delete(fn); },
  setProgress(p) {
    this.progress = p;
    this.progressListeners.forEach(fn => { try { fn(p); } catch (e) { console.warn('boot progress listener:', e); } });
  },

  // Warm: the same machine config, the CPU held until the state is in, then
  // run. The prompt was printed before the snapshot, so there is nothing to
  // wait for on the serial line; instead the sentinel protocol exec relies on
  // is exercised once, with a real command, and "ready" means it answered.
  // The guest's clock stopped at the snapshot, so it is set from the host's.
  // A machine that restores but cannot run a command is not restored.
  // The whole thing is under the image's boot timeout, like coldBoot: a
  // restore measures 0.3–0.5 s (BusyBox) and 4.7 s (Debian), but neither
  // emulator-loaded nor restore_state has a timeout of its own, so a state
  // that never loaded sat at 'vm starting…' forever, with Forget unreachable
  // behind it. Now it is a refused snapshot like any other: discarded, cold
  // boot, and the reason in the pill.
  // The source offer of what runs: an earlier build restored from its
  // snapshot is that build's, not the image's current one.
  sourcesOf(id) {
    const im = IMAGES[id];
    const old = id === this.bootedImage && this.restored && im.build && this.bootedBuild !== im.build && im.earlier && im.earlier[this.bootedBuild ?? ''];
    return old ? old.sources : im.sources;
  },

  async restore(image, snap) {
    const t0 = Date.now();
    const state = await Snapshots.read(image.id, this.store);
    // A snapshot of an earlier build runs on that build's disk (and keeps
    // that build's name when it is saved again).
    const earlier = !!image.build && snap.build !== image.build;
    this.construct(image, false, earlier ? image.earlier[snap.build ?? ''].config : image.config);
    this.bootedBuild = earlier ? snap.build : image.build ?? null;
    // Pinned: once the timeout below has won, this.emu is null and then the
    // cold boot's machine, and a restore_state that resolves late must not
    // run that one or send its probe down that one's serial line.
    const emu = this.emu;
    const work = (async () => {
      await new Promise(res => emu.add_listener('emulator-loaded', res));
      await emu.restore_state(state);
      if (this.emu !== emu) throw new Error('superseded by a cold boot');
      await emu.run();
      this._restoring = true;
      try { return await this._exec(`date -s @${Math.floor(Date.now() / 1000)} >/dev/null 2>&1; echo restored-ok`, 20000); }
      finally { this._restoring = false; }
    })();
    work.catch(() => {});   // a late failure after the timeout has already won is not unhandled
    let timer;
    const out = await Promise.race([work, new Promise((_, rej) => {
      timer = setTimeout(() => rej(new Error(`the snapshot did not restore within ${image.bootTimeoutMs / 1000}s`)), image.bootTimeoutMs);
    })]).finally(() => clearTimeout(timer));
    if (!/restored-ok/.test(out)) throw new Error('the restored machine did not answer on the serial line: ' + JSON.stringify(out.slice(0, 80)));
    this.restored = true;
    this.restoredFrom = { savedAt: snap.savedAt };
    track('vm_restored', { image: image.id, seconds: Math.round((Date.now() - t0) / 1000), mb: Math.round(snap.bytes / 1048576) });
  },

  // The default image lives on a CDN. A network that blocks it, or a host too
  // loaded to reach a prompt inside the budget, used to end at 'vm failed'
  // where the bundled BusyBox always worked. So the default — never an image
  // someone chose in Settings — falls back to BusyBox once, and says so.
  fallback: null,          // { from, reason } while a fallback is booting or running
  fellBack: false,         // once per page: the retry after a fallback shows 'failed'
  _execFrom: null,         // where the running exec's output starts in `serial`; the buffer is not trimmed under it
  async boot(imageId) {
    if (this.state === 'booting' || this.state === 'ready') return;
    // Before the served check: the arm's v86 is decided whatever v86 can do.
    if (EngineArm.fellBack && !this._armFallbackSent) {
      this._armFallbackSent = true;
      track('vm_fallback', { from: 'unkernel', reason: EngineArm.fellBack });
    }
    let served;
    try { served = await this.available(); } catch (e) { served = e; }
    if (served === false) return this.set('unavailable');
    if (Unkernel.on) return Unkernel.boot(this);
    const id = imageId || this.image;
    if (!IMAGES[id]) throw new Error('unknown image: ' + id);
    // The image is named BEFORE the state is announced: 'booting' listeners
    // read IMAGES[VM.bootedImage].label for the pill, and between the two
    // the read was of undefined — a 1-in-4 page error in machine.mjs that
    // only a listener running inside that gap could see.
    this.bootedImage = id;
    this.set('booting');
    this.bootStarted = Date.now();
    this.bootPerf = performance.now();
    this.bootHiddenFrom = Hidden.total();
    this.store = null; this.storeError = ''; this.restored = false; this.restoredFrom = null; this.bootedBuild = null;
    this.keptSnapshot = false; this.restoreError = ''; this.snapshotError = ''; this._written = new Set();
    this.ttyState = ''; this.ttyError = ''; this.ttyMs = 0; this.ttyRestore = '';
    this._bootSeq++; this._ttyTried = false; this._ttyRetries = 0; this._ttyRun = null;
    clearTimeout(this._ttyTimer); this._ttyTimer = 0;
    this.route = false; this.netError = '';
    const seq = this._bootSeq;
    const watch = this.watchdog(IMAGES[id]);
    try {
      if (served !== true) throw Object.assign(new Error(`the machine's files did not answer (${V86_ASSETS}libv86.js): ${served.message}`), { fallbackReason: 'unreachable' });
      await watch.within(loadScriptOnce(V86_ASSETS + 'libv86.js'), 'loading v86');
      this.watchRelay();

      this.screen = document.createElement('div');
      this.screen.className = 'vm-screen'; // replay.js blocks it: the machine's screen is never recorded
      this.screen.tabIndex = 0;
      this.screen.style.cssText = 'background:#000;height:100%;overflow:auto;outline:none';
      this.screen.innerHTML = `<div style="white-space:pre;font:14px/1.15 'JetBrains Mono',monospace;color:var(--titletext);padding:6px"></div><canvas style="display:none"></canvas>`;
      this.screen.addEventListener('click', () => this.screen.focus());
      this.screen.addEventListener('focus', () => this.syncKeyboard());
      this.screen.addEventListener('blur', () => this.syncKeyboard());

      const image = IMAGES[id];
      this.bootedRelay = this.relay;
      // v86 retries a missing disk forever; check the CDN once so a bad URL or
      // a blocked network fails in a second with a reason, not in six minutes.
      if (image.preflight) {
        const ok = await watch.within(fetch(image.preflight, { method: 'HEAD', signal: AbortSignal.timeout(PROBE_MS) }).then(r => r.ok, () => false), 'reaching the image');
        if (!ok) throw Object.assign(new Error(`${image.label} image is not reachable at ${image.preflight}`), { fallbackReason: 'unreachable' });
      }
      // v86 fetches a streamed disk one chunk at a time, when the kernel asks
      // and not before, so a boot is ~100 round trips in a row: the same build
      // booted in 27 s from localhost and 55 s from CloudFront. boot.txt is
      // the list a boot touches (scripts/alpine/warm.mjs); fetching them all
      // at once lands them in the HTTP cache, where v86's own requests find
      // them. Not awaited: v86 asks for whatever is missing anyway.
      if (image.warm) {
        const base = image.warm.slice(0, image.warm.lastIndexOf('/') + 1);
        fetch(image.warm).then(r => r.ok ? r.text() : Promise.reject(new Error(r.status + ' for ' + image.warm)))
          .then(list => Promise.all(list.trim().split('\n').map(name =>
            fetch(base + name).then(r => r.arrayBuffer(), () => null))))
          .catch(e => console.warn('warm list skipped:', e.message));
      }

      // The store is pinned here, and the boot always looks in it, even when
      // it will not restore: what is there decides whether this boot may
      // snapshot at all (below). The recovery rule from the loader applies
      // to the restore: a boot that is already recovering, or asked to be
      // plain, runs the machine from scratch and leaves the snapshot where it
      // is. And a snapshot that fails to restore is forgotten and the machine
      // cold-boots — it must never be a dead machine that fails the same way
      // on every reload.
      const b = window.__vibeosBoot || {};
      let snap = null;
      try {
        // A storage call that never answers costs the snapshot, not the boot.
        const capped = (p, step) => watch.within(Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(`${step} did not answer in ${PROBE_MS / 1000} s`)), PROBE_MS))]), step);
        this.store = await capped(Snapshots.current(), 'opening browser storage');
        snap = await capped(Snapshots.stat(image.id, this.store), 'reading the snapshot');
      } catch (e) {
        this.store = null;
        this.storeError = this.restoreError = 'could not look for a snapshot: ' + e.message;
      }
      const kept = !!(snap && (b.recovering || b.safe || snap.keep));   // a boolean: ?stock=1 read undefined (tavc.5.2)
      this.keptSnapshot = kept;
      this.keptWhy = !kept ? '' : snap.keep ? 'it is of a build this page does not carry' : '?safe=1 or recovery';
      if (snap && !kept) {
        try { await this.restore(image, snap); }
        catch (e) {
          this.restoreError = e.message;
          track('vm_restore_failed', { image: image.id, code: restoreFailure(String(e.message)) });
          await this.discard();
          this.serial = '';
          try { await Snapshots.forget(image.id, this.store); }
          catch (e2) { this.restoreError += ' (and it could not be deleted: ' + e2.message + ')'; }
        }
      }
      if (!this.restored) { this.bootedBuild = image.build ?? null; await this.coldBoot(image, watch); }
      watch.stop();

      this.hookWrites();
      this.bootSeconds = (Date.now() - this.bootStarted) / 1000;
      // Announced once. A second set('ready') used to sit inside the relay
      // block below, and everything that runs on 'ready' ran twice.
      this.set('ready');
      // 11 properties with arm, engine and ds (8 own: seconds, image, restored,
      // hidden_ms, iso_ms, iso_cached, os, mobile), under EVENT_MAX_PROPS = 12 (track).
      track('vm_ready', { seconds: Math.round(this.bootSeconds), image: this.bootedImage, restored: this.restored, hidden_ms: Hidden.total() - this.bootHiddenFrom, ...isoTiming(image, this.bootPerf), ...uaClass() });
      // Not in boot's failure path: the machine is up whether or not lo came
      // up, and a timeout or a Terminal Ctrl-C landing on this exec used to
      // flip a ready machine to 'failed'.
      if (image.loopback) {
        try { await this.exec(image.loopback); }
        catch (e) { console.warn(`loopback stayed down: ${e.message}`); }
      }
      await this.startTty(image);

      // The image brings the NIC up but does not ask for a lease, so a
      // configured relay would look broken until someone ran udhcpc by hand.
      // After a restore this runs again on purpose: the relay socket is v86's
      // and did not survive the snapshot. See lease() for the rest.
      if (this.bootedRelay) await this.lease(image, seq);

      // A cold boot earns a snapshot once it has settled, so the next load of
      // this image is a restore. Not after a restore: that would rewrite the
      // same state every boot for nothing. And not over a snapshot the boot
      // found and left alone (?safe=1, recovering): that one holds the
      // installs; a fresh kernel written over it is what safe mode promised
      // not to do.
      if (!this.restored && this.store && !kept) {
        setTimeout(() => { if (this.ready() && this.bootedImage === image.id) this.snapshot('first boot').catch(() => {}); }, this.AUTO_SNAPSHOT_MS);
      }
    } catch (e) {
      watch.stop();
      const seconds = Math.round((Date.now() - this.bootStarted) / 1000);
      const reachedReady = this.state === 'ready';
      const canFallBack = !reachedReady && !!e.fallbackReason && id !== 'busybox'
        && !this.chosenImage && !this.fellBack;
      // vm_failed is what the visitor sees; a default that falls back and
      // boots is vm_fallback, not a failure, or the two would double count.
      if (!canFallBack) {
        track('vm_failed', { image: id, seconds, reason: bootFailure(e), engine: 'v86', ...uaClass() });
        return this.set('failed', e.message);
      }
      this.fellBack = true;
      this.fallback = { from: id, reason: e.fallbackReason };
      track('vm_fallback', { from: id, reason: e.fallbackReason });
      await this.teardown();
      await this.boot('busybox');
    }
  },

  // A lease is an address AND a default route, read back from the guest —
  // not whatever the dhcp command printed. The link is bounced first after a
  // restore. Measured on BusyBox: after a restore the guest's DHCP discovers
  // do leave the card (four net0-send events on v86's bus) and nothing ever
  // comes back until the driver resets the device — ifconfig down/up — after
  // which the next request leases in under a second. A restored ne2k
  // receives nothing until it is reset.
  //
  // The bounce is also what takes the route away: a link going down drops
  // every route through it while the address stays. So a dhcp exec that then
  // failed — a timeout in a busy tab is enough — left a guest with its old
  // address and no default route, and the catch blanked VM.ip: apt said "Temporary
  // failure resolving", ping "Network is unreachable", the pill "no lease",
  // and nothing ever tried again (field report, debian, Safari, after
  // reload_os). Now the outcome is read back, and a lease without an address
  // or a route is redone — bounce, then dhcp — on NET_RETRY_MS, while the pill
  // says what is true in between.
  async lease(image, seq) {
    this.net = 'connecting';
    this.emit();
    const why = await this.leaseOnce(image, this.restored);
    if (seq !== this._bootSeq || this.state !== 'ready') return;
    this.leased = true;
    this._leaseVerdict(image, seq, why, 0);
  },
  // Only the first attempt is awaited by boot; the retries run behind it.
  _leaseVerdict(image, seq, why, attempt) {
    this.syncNet();
    if (!why) return;
    const delay = NET_RETRY_MS[attempt];
    this.netError = why + (delay ? ` — trying again in ${delay / 1000}s` : ` — gave up after ${attempt + 1} tries; restart the machine`);
    console.warn(`lease: ${this.netError}`);
    this.emit();
    if (!delay) return;
    setTimeout(async () => {
      if (seq !== this._bootSeq || this.state !== 'ready') return;
      const next = await this.leaseOnce(image, true);
      if (seq !== this._bootSeq || this.state !== 'ready') return;
      this._leaseVerdict(image, seq, next, attempt + 1);
    }, delay);
  },
  // One attempt; '' when the guest has an address and a default route, else
  // the reason. Never throws: every failure is a reason.
  async leaseOnce(image, bounce) {
    let err = '';
    try {
      if (bounce) await this.exec(image.netReset, 15000);
      await this.exec(image.dhcp, 45000);
    } catch (e) { err = 'dhcp failed: ' + e.message; }
    let ip = '', routes = '';
    try {
      ip = (await this.exec(image.ip)).trim();
      routes = (await this.exec(DEFAULT_ROUTE_CMD)).trim();
    } catch (e) { err = err || 'could not read the lease back: ' + e.message; }
    this.ip = /^\d+\.\d+\.\d+\.\d+$/.test(ip) ? ip : '';
    this.route = /^\d+$/.test(routes) && routes !== '0';
    if (this.ip && this.route) { this.netError = ''; return ''; }
    return err || (this.ip ? `the guest holds ${this.ip} but has no default route` : 'the guest has no address after dhcp');
  },

  refuseSnapshot(reason) {
    this.snapshotError = `not saved after ${reason}: this boot left the snapshot in ${this.store.where} alone (${this.keptWhy}), and nothing is written over it`;
    this.emit();
  },

  // Serialised behind exec: a state saved while a command is mid-flight would
  // restore into a shell that is waiting for output nobody will read.
  snapshot(reason) {
    const run = () => this._snapshot(reason || 'manual');
    const next = (this._queue || Promise.resolve()).then(run, run);
    this._queue = next.catch(() => {});
    return next;
  },

  // The store this boot looked in, and only if it still is the store: a
  // workspace opened since boot means the next boot will look somewhere
  // else, and writing here would either overwrite a snapshot the boot never
  // saw or leave one nobody will read.
  async snapshotStore() {
    if (!this.store) throw new Error('not saved: ' + this.storeError);
    const now = await Snapshots.current();
    if (!(await Snapshots.same(now, this.store))) {
      throw new Error(`not saved: the workspace changed since boot (the boot looked for a snapshot in ${this.store.where}; one saved now would go to ${now.where}, which was not checked). Reload, and snapshots go to ${now.where}.`);
    }
    return this.store;
  },

  async _snapshot(reason) {
    if (!this.ready()) throw new Error('the VM is not running');
    const t0 = Date.now();
    try {
      const store = await this.snapshotStore();
      const takenAt = Date.now();
      const state = await this.emu.save_state();
      const info = await Snapshots.write(this.bootedImage, state, store, takenAt, this.bootedBuild);
      this.snapshotInfo = { ...info, reason, ms: Date.now() - t0 };
      this.snapshotError = '';
      track('vm_snapshot', { image: this.bootedImage, reason: SNAPSHOT_REASONS.has(reason) ? reason : 'other', mb: Math.round(info.bytes / 1048576), seconds: Math.round((Date.now() - t0) / 1000) });
      this.emit();
      return this.snapshotInfo;
    } catch (e) {
      this.snapshotError = e.message;
      this.emit();
      throw e;
    }
  },

  async forgetSnapshot(image = this.bootedImage || this.image, store = this.store) {
    if (!store) throw new Error(this.storeError || 'the machine has not booted, so there is no snapshot store yet');
    const gone = await Snapshots.forget(image, store);
    if (this.snapshotInfo && this.snapshotInfo.image === image) this.snapshotInfo = null;
    this.emit();
    return gone;
  },

  // After a restore /mnt holds the snapshot's copy of the folder. A file
  // edited on disk since then was shadowed by that stale copy: the diff
  // called it 'differs' and never moved it, and the dock ran the old source.
  // On a cold boot the machine came up empty and the disk copy won; this is
  // that rule for a restored machine — the disk is newer than the snapshot,
  // and the machine has not written the file itself this boot.
  staleSinceRestore(name, diskModified) {
    return !!this.restoredFrom && diskModified > this.restoredFrom.savedAt && !this._written.has(name);
  },


  // ---- push-based sync, VM -> folder ----------------------------------
  // v86's 9p filesystem is plain JavaScript, so its write path can be wrapped.
  // That turns "poll every 60s" into "react when the VM actually writes",
  // which is the useful half of what a FUSE mount would give us. The other
  // half (folder -> VM on change) has no browser equivalent: there is no
  // directory-watch API, so that direction still polls.
  // Kept for the boot path to call; the listeners decide what a write means.
  // A write the guest made under /mnt, by root name (null: not at the root).
  // `guestOnly`: the caller already knows the write was the guest's (unkernel's
  // MemoryFs reports guest changes only), so a host write in flight at the
  // same moment (VM.suppress) must not swallow it (beads-tavc.66.8.1).
  _guestWrote(name, guestOnly = false) {
    if (this.suppress && !guestOnly) return;   // don't echo our own folder -> VM pushes
    if (name) this._written.add(name);
    // Listeners first and unconditionally: a subscriber that wants to react
    // to a specific file cannot afford the 800ms debounce meant for syncing.
    this._writeListeners.forEach(f => { try { f(); } catch {} });
    clearTimeout(this._flush);
    this._flush = setTimeout(() => this._writeSettled.forEach(f => { try { f(); } catch {} }), Unkernel.on ? UNKERNEL.settleMs : 800);
  },

  hookWrites() {
    if (Unkernel.on) return Unkernel.hookWrites(this);
    const fs = this.emu && this.emu.fs9p;
    if (!fs || fs.__hooked) return;
    fs.__hooked = true;
    // v86's Write does not touch the inode mtime (only CreateInode and a
    // guest setattr do), so which files this machine has written is kept
    // here, by name, for staleSinceRestore. /mnt is flat: root is inode 0.
    const nameOf = id => { for (const [n, i] of fs.inodes[0].direntries) if (i === id && n !== '.' && n !== '..') return n; return null; };
    const schedule = name => this._guestWrote(name);
    for (const name of ['Write', 'Unlink', 'ChangeSize']) {
      const orig = fs[name];
      if (typeof orig !== 'function') continue;
      fs[name] = function (...args) {
        const written = name === 'Unlink' ? args[1] : nameOf(args[0]);
        const r = orig.apply(this, args); schedule(written); return r;
      };
    }
  },

  /* ---- the machine interface -------------------------------------------

     Eight verbs is the whole of what the rest of the desktop needs from the
     VM: exec, readFile, writeFile, listFiles, onWrite, state+events,
     lifecycle, and screen. They were not written down before, so eight call
     sites reached past this object into VM.emu or the window.__v86 global,
     and a global back door is not an interface.

     Every verb here is async and takes and returns bytes or strings, so the
     whole surface could later sit behind postMessage without a single caller
     changing. screen is the one member that cannot: it is a DOM node the
     emulator owns and the UI adopts.
     -------------------------------------------------------------------- */

  _writeListeners: [],   // fire on every write, undebounced
  _writeSettled: [],     // fire once writes stop, for sync-shaped work

  ready() { return this.state === 'ready' && (!!this.emu || (Unkernel.on && !!Unkernel.vm)); },

  async readFile(path) {
    if (Unkernel.on) return Unkernel.readFile(path);
    if (!this.emu) throw new Error('the VM is not running');
    return this.emu.read_file(path);
  },

  // create_file goes through v86's set_data, never the hooked fs.Write, so
  // a `// @target vm` create_app or the VM half of Apps.save left the ledger
  // empty and Sync.auto pushed the disk copy over it after a restore. A
  // quiet write (Sync.push, the guest CLI) IS the disk copy and stays out.
  async writeFile(path, bytes) {
    if (Unkernel.on) {
      Unkernel.writeFile(path, bytes);
      if (!this.suppress) this._written.add(path.replace(/^.*\//, ''));
      return;
    }
    if (!this.emu) throw new Error('the VM is not running');
    const r = await this.emu.create_file(path, bytes);
    if (!this.suppress) this._written.add(path.replace(/^.*\//, ''));   // by root name, as the write hook keys it
    return r;
  },

  async readText(path) {
    return new TextDecoder().decode(await this.readFile(path));
  },

  async writeText(path, text) {
    return this.writeFile(path, new TextEncoder().encode(text));
  },

  // null, not [], when the machine cannot answer — callers already distinguish
  // "no files" from "no VM" and would otherwise report an empty disk.
  // Every entry under /mnt, recursively, as {parentid, name, type}: parentid 0
  // is the mount root and type is the inode's S_IFMT class. Only 'file' is
  // readable through read_file: a directory, a symlink (even one pointing at a
  // readable file — 9p does not follow it), a broken symlink and a FIFO all
  // throw 'File not found' (measured on busybox).
  listFiles() {
    if (Unkernel.on) return Unkernel.listFiles();
    const fs = this.emu && this.emu.fs9p;
    if (!fs) return null;
    const list = [];
    try { fs.GetRecursiveList(0, list); } catch { return null; }
    return list.filter(e => e.name && !/^\./.test(e.name))
               .map(e => ({ ...e, type: inodeType(fs.GetInode(fs.Search(e.parentid, e.name)).mode) }));
  },

  onWrite(fn, { settled = false } = {}) {
    const target = settled ? this._writeSettled : this._writeListeners;
    target.push(fn);
    return () => {
      const i = target.indexOf(fn);
      if (i >= 0) target.splice(i, 1);
    };
  },

  // Writes we make ourselves must not look like the guest writing.
  async writeQuietly(path, bytes) {
    this.suppress = true;
    try { return await this.writeFile(path, bytes); }
    finally { setTimeout(() => { this.suppress = false; }, 50); }
  },

  // ---- the tty: a byte stream on ttyS1 with its own shell ----------------
  //
  // exec is request/response over ttyS0 behind a sentinel: no stdin once the
  // command has started, no pty, and every app shares the agent's shell. A
  // terminal wants bytes both ways. v86 emulates uart1 (`uart1: true`); the
  // image starts a shell on it from ttyS0 at boot (IMAGES.<id>.tty), and
  // VM.tty(port) hands out ONE handle per port: the built-in Terminal and a
  // `// @requires tty` app cannot both read one line, so the second attach
  // throws naming the holder, and close() (the window closing) frees it.
  // The stream is its own buffer: nothing here touches `serial` or execResult.
  ttyState: '',        // '' | starting | ready | failed — VM.on listeners read it on every emit
  ttyError: '',
  ttyMs: 0,            // how long the ttyS1 shell took to reach its prompt
  ttyRestore: '',      // after a restore: 'survived' (the snapshot's shell answered) | 'busy' (a program holds the line) | 'restarted'
  get ttyReady() { return this.ttyState === 'ready'; },
  _bootSeq: 0,         // which boot a delayed retry belongs to; a restart makes it stale
  _ttyTried: false,    // an attempt ran this boot, so the next one counts the readers first
  _ttyRetries: 0,      // timed retries used (TTY_RETRY_MS)
  _ttyRun: null,       // the attempt in flight; a second caller waits on it
  _ttyTimer: 0,
  _tty: {},

  _ttyByte(port, b) {
    const t = this._tty[port];
    t.chunk.push(b);
    t.tail = (t.tail + String.fromCharCode(b)).slice(-200);
    if (!t.flush) t.flush = setTimeout(() => this._ttyFlush(port), 0);
  },
  _ttyFlush(port) {
    const t = this._tty[port];
    t.flush = 0;
    const bytes = Uint8Array.from(t.chunk);
    t.chunk = [];
    for (const fn of t.listeners) { try { fn(bytes); } catch (e) { console.warn(`tty listener threw: ${e.message}`); } }
    if (t.pendingResize && this._ttyAtPrompt(port)) this._ttyResizeSoon(port);
  },
  // 80 ms after the prompt, not in the same flush: the terminal's reply to
  // the prompt's `\e[6n` goes out in that flush too, and busybox 1.36's
  // read_key drops whatever it read together with a cursor-position reply —
  // measured on alpine: `stty cols ` vanished and `90 rows 25` ran as a
  // command (`sh: 90: not found`). The tail is checked again at send time.
  _ttyResizeSoon(port) {
    const t = this._tty[port];
    if (t.resizeTimer) return;
    t.resizeTimer = setTimeout(() => {
      t.resizeTimer = 0;
      if (t.pendingResize && this._ttyAtPrompt(port)) this._ttySendResize(port);
    }, 80);
  },
  // "At a prompt" is what the last bytes on the line say, ANSI stripped —
  // the same PROMPT_TAIL exec waits for on ttyS0. A write() clears the tail:
  // after typing, the line is not at a prompt until the shell prints one.
  // The tail is flattened first: a query (`\e[6n`, after the prompt on
  // alpine) and an SGR vanish, every other escape is a line break — vi
  // leaves `\e[24;1H\e[K\e[?1049l~% `, a prompt at the start of a line the
  // terminal drew, not the bytes — and anything unprintable goes (the first
  // prompt after a cold boot arrives as `\xff~% ` on busybox).
  // A CSI may carry a private prefix (`<=>?`) and a two-byte escape is a
  // break too: vim on debian leaves `\e[?1l\e>\e[?1049l…\e[>4;m` right
  // before bash prints `root@vibeos:~# ` on the same line, and with the
  // `[0-9;?]` class alone `[>4;m` survived glued to the prompt, so the first
  // resize after vi queued until the next prompt (measured, tty.mjs).
  _ttyAtPrompt(port) {
    const flat = this._tty[port].tail.replace(/\x1b\[[0-9;?<=>]*[nm]/g, '').replace(/\x1b\[[0-9;?<=>]*[a-zA-Z]/g, '\n').replace(/\x1b[()][A-Za-z0-9]|\x1b[^\[]/g, '\n').replace(/[^\x20-\x7e\r\n]/g, '');
    return TTY_PROMPT_TAIL.test(flat.slice(-80));
  },
  // A write that is only escape sequences is the terminal answering a query
  // (`\e[24;80R` to `\e[6n`, which ash on alpine sends after every prompt) —
  // the shell prints nothing back for it, so clearing the tail there left
  // the line "not at a prompt" for good and every resize queued forever
  // (measured: nano laid out for 80 columns in a 76-column pane).
  _ttySend(port, data) {
    const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data;
    if (!(bytes instanceof Uint8Array)) throw new Error('tty.write takes a string or a Uint8Array');
    const typed = String.fromCharCode(...bytes.subarray(0, 64)).replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '') !== '';
    if (typed) this._tty[port].tail = '';
    this.emu.serial_send_bytes(port, bytes);
  },
  _ttySendResize(port) {
    const { cols, rows } = this._tty[port].pendingResize;
    this._tty[port].pendingResize = null;
    this._ttySend(port, `stty cols ${cols} rows ${rows}\n`);
  },
  async _ttyPrompt(port, maxMs) {
    const t0 = Date.now();
    while (!this._ttyAtPrompt(port)) {
      if (Date.now() - t0 > maxMs) return false;
      await new Promise(r => setTimeout(r, 60));
    }
    return true;
  },

  // Runs after 'ready', guarded like the loopback exec: a machine whose
  // second line never answers is a machine without a tty, not a failed one.
  // After a restore the snapshot's shell is still in RAM and the uart state
  // came back with it. ttyS0 is asked first whether anything reads the line
  // (the shell, or top/vi/a sleep the snapshot caught mid-command — the
  // auto-snapshot after a cold boot or an apt install lands wherever the
  // Terminal is): if so an Enter tells a prompt ('survived') from a running
  // program ('busy', ready without a prompt), and only an unowned line gets
  // the boot line again. Before the count, a probe that saw no prompt under
  // top started a second shell over the first, and each got half the keys.
  //
  // A failed start is tried again on TTY_RETRY_MS and then on demand
  // (retryTty: the Terminal opening, api.tty(), a tty app's window). Every
  // attempt after the first counts the readers first, exactly as a restore
  // does, so a retry can never start a second shell over one an earlier
  // attempt did start — two readers on one tty each get half the keys.
  startTty(image) {
    if (this._ttyRun) return this._ttyRun;
    clearTimeout(this._ttyTimer); this._ttyTimer = 0;
    const seq = this._bootSeq;
    this._ttyRun = this._ttyAttempt(image, seq).finally(() => { if (seq === this._bootSeq) this._ttyRun = null; });
    return this._ttyRun;
  },
  // On demand, after the timed retries: a no-op unless the line is 'failed'.
  retryTty() {
    if (this._ttyRun) return this._ttyRun;
    if (this.state !== 'ready' || this.ttyState !== 'failed') return Promise.resolve();
    return this.startTty(IMAGES[this.bootedImage]);
  },
  async _ttyAttempt(image, seq) {
    const port = TTY_PORTS[0];
    const probe = this.restored || this._ttyTried;
    const retry = this._ttyTried;
    this._ttyTried = true;
    this.ttyState = 'starting'; this.ttyError = ''; this.ttyRestore = '';
    this.emit();
    const t0 = Date.now();
    let error = '';
    try {
      let start = !!image.tty;
      if (probe) {
        const readers = (await this.exec(`ls -l /proc/[0-9]*/fd/0 2>/dev/null | grep -c /dev/ttyS${port}`, retry ? 20000 : 10000)).trim();
        if (!/^\d+$/.test(readers)) throw new Error(`could not count the readers of ttyS${port}${this.restored ? ' after the restore' : ''}: ${JSON.stringify(readers.slice(0, 80))}`);
        if (readers === '0') this.ttyRestore = this.restored ? 'restarted' : '';
        else {
          this._ttySend(port, '\n');
          const alive = await this._ttyPrompt(port, 3000);
          this.ttyRestore = alive ? 'survived' : 'busy';
          start = false;
        }
      }
      if (start) await this.exec(image.tty);
      const deadline = 15000;
      if (this.ttyRestore !== 'busy' && !(await this._ttyPrompt(port, deadline))) {
        throw new Error(`no shell prompt on ttyS${port} within ${deadline / 1000}s (last bytes: ${JSON.stringify(this._tty[port].tail.slice(-60))})`);
      }
    } catch (e) { error = e.message; }
    if (seq !== this._bootSeq) return;   // a restart replaced this machine meanwhile
    if (!error) {
      this.ttyMs = Date.now() - t0;
      this.ttyState = 'ready';
      this.emit();
      return;
    }
    const delay = TTY_RETRY_MS[this._ttyRetries];
    console.warn(`tty stayed down: ${error}`);
    this.ttyState = 'failed';
    this.ttyError = error + (delay ? ` — trying again in ${delay / 1000}s` : ' — tried again when a terminal opens');
    if (delay) {
      this._ttyRetries++;
      this._ttyTimer = setTimeout(() => {
        this._ttyTimer = 0;
        if (seq === this._bootSeq && this.state === 'ready' && this.ttyState === 'failed') this.startTty(image);
      }, delay);
    }
    this.emit();
  },

  tty(port = 1, holder = 'unnamed') {
    if (!TTY_PORTS.includes(port)) throw new Error(`no ttyS${port}: the machine has ttyS${TTY_PORTS.join(', ttyS')}`);
    if (this.state !== 'ready') throw new Error('Linux is not running yet.');
    if (Unkernel.on) return Unkernel.tty(this, port, holder);
    if (this.ttyState === 'failed') {
      this.retryTty();
      throw new Error(`the tty failed (${this.ttyError}); trying it again now — open it again in a moment`);
    }
    if (this.ttyState !== 'ready') throw new Error(`the tty is ${this.ttyState || 'not started'}${this.ttyError ? ': ' + this.ttyError : ''}`);
    const t = this._tty[port];
    if (t.holder) throw new Error(`ttyS${port} is held by ${t.holder}; close that window first`);
    t.holder = holder;
    const mine = new Set();
    let closed = false;
    const open = () => { if (closed) throw new Error(`this tty handle is closed (${holder})`); };
    return {
      port, holder,
      write: data => { open(); this._ttySend(port, data); },
      onData: fn => {
        open();
        if (typeof fn !== 'function') throw new Error('tty.onData takes a function');
        t.listeners.add(fn); mine.add(fn);
        return () => { t.listeners.delete(fn); mine.delete(fn); };
      },
      resize: (cols, rows) => {
        open();
        if (!Number.isInteger(cols) || !Number.isInteger(rows) || cols < 2 || rows < 2) throw new Error(`tty.resize: cols and rows must be integers >= 2, got ${cols}x${rows}`);
        t.pendingResize = { cols, rows };
        if (this._ttyAtPrompt(port)) this._ttyResizeSoon(port);
      },
      close: () => {
        if (closed) return;
        closed = true;
        for (const fn of mine) t.listeners.delete(fn);
        mine.clear();
        t.pendingResize = null;
        if (t.holder === holder) t.holder = null;
        this.emit();   // a pane waiting for the line (a reload_ui trial's Terminal) attaches on this
      },
    };
  },

  // A real command, with output captured. A sentinel marks the end so we never
  // have to guess where output stops.
  // One serial line, so one command at a time: a second exec while the first
  // is still running (boot's own dhcp, a user typing during a slow apt) would
  // interleave both outputs and each would claim the other's lines.
  exec(cmd, timeoutMs = 20000) {
    checkTimeout(timeoutMs);
    if (Unkernel.on) return Unkernel.exec(this, cmd, timeoutMs);
    const run = () => this._exec(cmd, timeoutMs);
    const next = (this._queue || Promise.resolve()).then(run, run);
    this._queue = next.catch(() => {});
    // An install only lives in memory (the Debian disk is streamed), so it
    // earns a snapshot. Here, on the one path every shell goes through — the
    // agent's vm_exec, the Terminal window, api.shell — so "after every apt
    // install" is true of all three, not only the agent's. By command shape,
    // not by result: apt's exit status is not in the output exec returns.
    // Queued behind exec, which means an install backgrounded with & is
    // snapshotted while still running; the finished state is caught by the
    // next apt command or by Snapshot now.
    // Under the same gate as the first-boot snapshot: a boot that left the
    // snapshot alone (?safe=1, recovering) does not write over it here either,
    // and says so where the Machine tab reads.
    if (APT_INSTALL.test(cmd)) next.then(() => this.keptSnapshot ? this.refuseSnapshot('apt install') : this.snapshot('apt install').catch(() => {}), () => {});   // the failure is on VM.snapshotError
    return next;
  },

  // Ctrl-C on the serial line: SIGINT to whatever the shell is running. The
  // exec waiting on that command must reject too: ash drops the ` echo mark`
  // queued behind an interrupted command (measured in exec-timeout.mjs), so
  // without this stamp the Terminal's 600 s exec would sit out its whole
  // timeout on a line that was free after one keypress.
  interrupt() {
    if (this.state !== 'ready') throw new Error('Linux is not running yet.');
    this.interruptedAt = Date.now();
    if (Unkernel.on) return Unkernel.interrupt();
    this.emu.serial0_send('\x03');
  },

  // The shell is back at its line editor once the serial line ends in its
  // prompt. Bounded: a program that ignores SIGINT never gets there.
  async _atPrompt(maxMs) {
    const t0 = Date.now();
    while (!PROMPT_TAIL.test(this.serial.slice(-80))) {
      if (Date.now() - t0 > maxMs) return false;
      await new Promise(r => setTimeout(r, 60));
    }
    return true;
  },

  async _exec(cmd, timeoutMs) {
    // _restoring: the one command that decides whether a restored machine
    // gets to be 'ready' at all, so it runs before the state says so.
    if (this.state !== 'ready' && !this._restoring) throw new Error('Linux is not running yet.');
    const mark = `__VOS${++this.seq}__`;
    const from = this.serial.length;
    this._execFrom = from;
    try {
      return await this._collect(cmd, mark, from, timeoutMs);
    } finally {
      this._execFrom = null;
    }
  },

  async _collect(cmd, mark, from, timeoutMs) {
    this.emu.serial0_send(`${cmd}\n echo ${mark}\n`);
    const t0 = Date.now();
    for (;;) {
      const out = execResult(this.serial.slice(from), cmd, mark);
      if (out !== null) return out;
      const interrupted = this.interruptedAt > t0;
      if (interrupted || Date.now() - t0 > timeoutMs) {
        // The command is still holding the one serial line; leave it and every
        // later exec waits behind it. Ctrl-C frees it, and ash drops the
        // ` echo mark` it had buffered behind the command (measured: the mark
        // of an interrupted exec never reaches the line). Then wait for the
        // prompt before the next exec types: bytes sent while the tty is still
        // cooked are echoed once by the tty and again by the line editor, and
        // the tty's echo of ` echo mark` used to pass for the result.
        // Someone else's Ctrl-C (the Terminal's) already sent the \x03; the
        // same wait applies, and the error says whose it was.
        if (!interrupted) this.interrupt();
        const back = await this._atPrompt(3000);
        const err = new Error((interrupted
          ? `interrupted: ${cmd} — Ctrl-C on the machine's shell`
          : `timed out after ${timeoutMs / 1000}s: ${cmd} — sent Ctrl-C to the machine's shell`)
          + (back ? '' : ', and the prompt did not come back within 3s'));
        err.interrupted = interrupted;
        throw err;
      }
      await new Promise(r => setTimeout(r, 120));
    }
  },
};

function loadScriptOnce(src) {
  if (window.__v86loaded) return window.__v86loaded;
  window.__v86loaded = new Promise((res, rej) => {
    const s = document.createElement('script');
    s.src = src; s.onload = res; s.onerror = () => rej(new Error('could not load ' + src));
    document.head.appendChild(s);
  });
  return window.__v86loaded;
}

const VM_LABEL = {
  off: 'vm off', unavailable: 'no vm', booting: 'vm starting…',
  ready: 'vm ready', failed: 'vm failed',
};

const FALLBACK_REASON = { unreachable: 'could not be fetched', timeout: 'took too long' };
// 'alpine could not be fetched — running busybox': the whole story in the pill.
function fallbackLine() {
  const f = VM.fallback;
  if (!f) return '';
  const what = `${f.from} ${FALLBACK_REASON[f.reason]}`;
  return VM.state === 'ready' ? `${what} — running ${VM.bootedImage}` : `${what} — starting ${IMAGES.busybox.label.toLowerCase()}`;
}
