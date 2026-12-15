/* vibeOS kernel — the model, the theme store, the web tools, the guest bridge
 * and the agent loop. Loaded after kernel/workspace.js; never hot-reloads.
 */

/* ---------- the model, when a server is holding a key ------------------ */

// What the model gets to remember. Six turns — three exchanges — was the
// window on every path, so a chat restored with 28 turns reached the model as
// its last three and "do you remember?" got "only in this chat". The window
// is now bounded by size, not by a count that fit one screenshot: the last
// forty turns, trimmed from the front until they fit the budget, and always
// starting on a user turn so the pairs stay aligned. The server applies the
// same rule (app/api/openai/generate/route.ts) so it never cuts what is sent.
const HISTORY_TURNS = 40, HISTORY_CHARS = 24000;
function historyWindow(history) {
  let turns = (history || []).slice(-HISTORY_TURNS);
  let size = turns.reduce((n, h) => n + String(h.content || '').length, 0);
  while (turns.length && size > HISTORY_CHARS) size -= String(turns.shift().content || '').length;
  while (turns.length && turns[0].role !== 'user') turns.shift();
  return turns;
}

// Our own hops away (sign-up, checkout): a guest write still on its way to
// the workspace is saved first, bounded at 5 s (Sync.drain). On unkernel /mnt
// does not survive leaving the page, and the hop to checkout is the worst
// moment to lose one (beads-tavc.66.7).
// The trip is ours, so the leave-page guard must not ask about it: on the way
// to checkout with a conversation on screen it asked "Leave site?" in front of
// Stripe, and a dismiss kept the person on /app (beads-tavc.16.47). A turn
// still running keeps the question. Still on this page 10 s later, something
// else stopped the navigation, and the guard is armed again.
function leaveFor(url) {
  return Promise.resolve(typeof Sync !== 'undefined' && Sync.drain()).catch(() => {}).then(() => {
    if (!Chat.running) {
      window.__vibeosIntentionalUnload = true;
      let left = false;
      addEventListener('pagehide', () => { left = true; }, { once: true });
      setTimeout(() => { if (!left) window.__vibeosIntentionalUnload = false; }, LEAVE_REARM_MS);
    }
    location.href = url;
  });
}
const LEAVE_REARM_MS = 10000;

/* A vibeOS account (Hexclave, served by the Next app — never in this tree).
   Who is signed in comes from /api/hosted (Hosted below); the connect card's
   Get 500 free credits is the sign-up door. /auth/sign-up runs the hosted
   sign-up and comes back to /app; it leaves `vibeos-account-new` in
   sessionStorage when the account is younger than the trip, read once here. */
const Account = {
  // Our own email-code step (beads-tavc.16.17); the hosted page with Google
  // and GitHub is its Other options.
  SIGNUP: '/auth/email?next=/app',
  NEW_FLAG: 'vibeos-account-new',
  FROM_FLAG: 'vibeos-signup-from',
  // Which way in the sign-up pages took (google | code | link | hosted), left
  // by /auth/email and /auth/sign-up; rides sign_up_returned,
  // account_created and credits_granted so the read splits by door.
  VIA_FLAG: 'vibeos-signup-via',
  VIAS: ['google', 'code', 'link', 'hosted'],
  via: '',
  withVia(props) { return this.via ? { ...props, via: this.via } : props; },
  // Every "Try it free" goes through here: the click is tracked with where it
  // was, and the tab remembers it for account_created when it comes back.
  // The hop is ours, so the leave-page guard (boot.js) must not ask about it:
  // with a chat restored from system/chat.json, the browser's "Leave site?"
  // prompt stood between the click and /auth/email, and Cancel left the card
  // on "Taking you to sign up…" with try_free_click counted and no sign-up
  // page (device 564146, 10-15). The log is on disk, so leaving loses nothing
  // — unless a turn is running, which the guard still protects.
  // Still on this page HOP_BLOCKED_MS later: something else stopped the
  // navigation; say so and let the card be clicked again.
  HOP_BLOCKED_MS: 10000,
  trySignUp(from) {
    track('try_free_click', { from });
    try { sessionStorage.setItem(this.FROM_FLAG, 'try_free'); } catch {}
    if (!Chat.running) window.__vibeosIntentionalUnload = true;
    let left = false;
    addEventListener('pagehide', () => { left = true; }, { once: true });
    leaveFor(this.SIGNUP);
    setTimeout(() => {
      if (left) return;
      window.__vibeosIntentionalUnload = false;
      track('sign_up_hop_blocked', { from });
      Connect.emit('hop-blocked');
    }, this.HOP_BLOCKED_MS);
  },
  // 'new' | 'existing' | '': how this page came back from the sign-up trip,
  // for the welcome (Welcome below, once /api/hosted says who is signed in).
  returned: '',
  reported: false,
  noteNewAccount() {
    try {
      const v = sessionStorage.getItem(this.VIA_FLAG);
      if (v !== null) { sessionStorage.removeItem(this.VIA_FLAG); if (this.VIAS.includes(v)) this.via = v; else console.error('unknown sign-up via: ' + v); }
    } catch {}
    let fresh = false;
    try { fresh = sessionStorage.getItem(this.NEW_FLAG) === '1'; if (fresh) sessionStorage.removeItem(this.NEW_FLAG); } catch {}
    if (!fresh) {
      // Back from the card's sign-up into an account that already existed.
      try {
        if (sessionStorage.getItem(this.FROM_FLAG) === 'try_free') { this.returned = 'existing'; sessionStorage.removeItem(this.FROM_FLAG); }
      } catch {}
      return;
    }
    // The insights script is deferred and the kernel can run before it has
    // defined window.va; track() drops an event with no va.
    // Which door the sign-up came through (beads-tavc.16.7): Try it free
    // marks the tab before it leaves (Account.trySignUp); anything else is other.
    let from = 'other';
    try { if (sessionStorage.getItem(this.FROM_FLAG) === 'try_free') from = 'try_free'; sessionStorage.removeItem(this.FROM_FLAG); } catch {}
    this.returned = 'new';
    if (window.va || document.readyState === 'complete') track('account_created', this.withVia({ from }));
    else addEventListener('load', () => track('account_created', this.withVia({ from })), { once: true });
  },
};
Account.noteNewAccount();

/* Back from Stripe (beads-tavc.16.52): 15 subscribe clicks reached Stripe and
   none paid, and nothing said whether they cancelled there or came back.
   /api/billing/checkout returns to /app?billing=done (paid), ?billing=cancel
   (Stripe's back link) or ?billing=trial (the card trial). checkout_returned
   {result: done | cancel, product} once per return; the product is what
   Hosted.checkout left in sessionStorage before it left ('unknown' when the
   tab lost it). done and cancel are taken off the URL here; trial stays for
   Welcome.maybeTrialBack, which cleans it. */
const CheckoutReturn = {
  FLAG: 'vibeos-checkout-product',
  PRODUCTS: ['pro', 'topup', 'trial'],
  note() {
    const m = location.search.match(/[?&]billing=(done|cancel|trial)(?:&|$)/);
    if (!m) return;
    const result = m[1] === 'cancel' ? 'cancel' : 'done';
    let product = m[1] === 'trial' ? 'trial' : 'unknown';
    try {
      const left = sessionStorage.getItem(this.FLAG);
      sessionStorage.removeItem(this.FLAG);
      if (product === 'unknown' && this.PRODUCTS.includes(left)) product = left;
    } catch {}
    if (m[1] !== 'trial') {
      const url = new URL(location.href);
      url.searchParams.delete('billing');
      history.replaceState(history.state, '', url.pathname + url.search + url.hash);
    }
    const send = () => track('checkout_returned', { result, product });
    if (window.va || document.readyState === 'complete') send();
    else addEventListener('load', send, { once: true });
  },
};
CheckoutReturn.note();

/* Hosted AI (beads-tavc.16.3): the built-in agent on vibeOS's own model for a
   signed-in person, paid in credits (500 free at sign-up). The route
   (/api/hosted/generate) meters every step on the server; this holds what
   the desktop shows — on or off here, signed in or not, the balance — read
   once at load from /api/hosted and updated from every step's reply. A
   pasted key and a ChatGPT login stay free and win (Gen._setProvider puts
   hosted last). `enabled` is the server's HOSTED_AI_ENABLED: off, nothing
   hosted is offered anywhere. The static mirror has no /api (404) and the
   container answers enabled: false. */
const Hosted = {
  STATUS: '/api/hosted',
  GENERATE: '/api/hosted/generate',
  // A step needs this much headroom at most (the route's worst case: a full
  // prompt plus 16k output tokens at the output price, x100 x2), so a balance
  // under it reads as low, not as a bug.
  HEADROOM: 50,
  enabled: false, signedIn: false, balance: null, grantPaused: false, paused: false, pro: false, model: '',
  // The two hosted models, from /api/hosted ([{provider, id, label}]), and
  // which one this browser picked in Settings › Model (beads-tavc.16.10).
  // The server checks the provider against its own list; this is only the pick.
  models: [], defaultProvider: 'openai',
  CHOICE_KEY: 'vibeos-hosted-model',
  get choice() {
    let c = null;
    try { c = localStorage.getItem(this.CHOICE_KEY); } catch {}
    return this.models.some(m => m.provider === c) ? c : this.defaultProvider;
  },
  setChoice(provider) {
    if (!this.models.some(m => m.provider === provider)) throw new Error('hosted AI has no model for ' + provider);
    try { localStorage.setItem(this.CHOICE_KEY, provider); } catch {}
    track('hosted_model_switch', { to: provider });
    Gen.setProvider();
    Gen.emit();
  },
  get chosen() { return this.models.find(m => m.provider === this.choice) || null; },
  // "Use my vibeOS credits" (beads-tavc.16.22): hosted AI wins over a pasted
  // key and a ChatGPT login in this browser, which both stay where they are.
  // D2 hit their ChatGPT plan's limit twice with 537 credits unused, because
  // the login wins; the only way over was logging out of ChatGPT by hand.
  // Settings › Model turns it off. Read by Gen._setProvider.
  PREFER_KEY: 'vibeos-prefer-hosted',
  PREFER_COPY: {
    use: n => `Use my vibeOS credits (${n})`,
    // Echo (vibeos-writer). "used now", not "first": there is no fall-back
    // to the login or key when the credits run out; that is the paywall.
    on: { oauth: 'vibeOS credits are used now. Your ChatGPT login is still saved.', key: 'vibeOS credits are used now. Your API key is still saved.' },
    back: { oauth: 'Use ChatGPT again', key: 'Use my API key again' },
  },
  get preferred() { try { return localStorage.getItem(this.PREFER_KEY) === '1'; } catch { return false; } },
  prefer(on, from) {
    try { on ? localStorage.setItem(this.PREFER_KEY, '1') : localStorage.removeItem(this.PREFER_KEY); } catch {}
    track('hosted_prefer', { on: on ? 'yes' : 'no', from });
    Gen.setProvider();
  },
  // This turn's spend, summed from its steps' replies, for hosted_turn.
  turnCredits: 0, turnCost: 0, turnProvider: '',
  turnStart() { this.turnCredits = 0; this.turnCost = 0; this.turnProvider = this.choice; },
  noteStep(j) {
    if (typeof j.credits === 'number') this.turnCredits += j.credits;
    if (typeof j.costUsd === 'number') this.turnCost += j.costUsd;
    if (typeof j.provider === 'string') this.turnProvider = j.provider;
  },
  // Signed in, the free credits used up, no credits left and not Pro: the
  // chat, api.ai and the agent bridge need Pro, bring-your-own included
  // (pm's spec 16.1 §4, aleks's pick b). The server decides; signing out
  // restores free bring-your-own, a loophole the spec accepts.
  byoLocked: false,
  firstTurn: false,   // no metered step yet on this account (from /api/hosted)
  // PURCHASES_ENABLED on the server: Subscribe / Top up are offered only
  // then (Hexclave's test-mode checkout grants with no card).
  purchases: false,
  // The card trial (beads-tavc.16.35): a new account's free credits come from
  // adding a card in Stripe (setup mode, never charged). 'add-card' while
  // owed them, 'card-used' when the card it added already had a trial, null
  // otherwise (older accounts keep the no-card grant). Not gated on purchases.
  trial: null,
  TRIAL_LINE: "Add a card to get $5 free. We won't charge it.",
  TRIAL_BUTTON: 'Add a card',
  TRIAL_USED_LINE: 'This card was already used for a free trial.',
  TRIAL_BACK_LINE: 'Card saved. Your $5 in credits will show up in a moment.',
  // One per hosted chat turn (beads-tavc.16.7): ok, the account's first,
  // and whether the cap or the free pause refused it.
  // `vm` is the machine's state when the turn STARTED (off | unavailable |
  // booting | ready | failed), so a charge made before the machine was up
  // can be counted (beads-tavc.16.7).
  turnDone(code, vm) {
    // model: which provider the turn ran on; cost_usd and credits: what its
    // steps cost us and charged, summed from the replies (6 dp: per-model cost).
    track('hosted_turn', { ok: !code, first: this.firstTurn, paused: code === 'paused', vm,
      model: this.turnProvider || this.choice, cost_usd: Math.round(this.turnCost * 1e6) / 1e6, credits: this.turnCredits });
    if (!code) this.firstTurn = false;
  },
  // The chat's paywall card, said once where the refusal is recorded (the
  // chat repaints the card on every event, so the paint is not the place).
  // The reason is the true one (beads-tavc.16.31): 'headroom' when credits
  // were left but fewer than the step's worst case, 'zero_credits' at 0.
  paywall(code, spendable) {
    if (code === 'needs-pro') Paywall.open('zero_credits');
    // Hosted AI is paid only (tavc.95): the server's backstop when the send's own gate missed it.
    if (code === 'hard-paywall') Paywall.open(this.pro ? 'zero_credits' : 'hard_paywall');
    if (code === 'out-of-credits') Paywall.open(spendable > 0 ? 'headroom' : 'zero_credits');
  },
  PRO_LINE: "You've used your free credits. Pro ($20/mo, 3000 credits a month, they roll over) keeps the AI going, with ours or your own key or agent.",
  FINAL_LINE: 'Purchases are final. Pro renews monthly until you cancel; cancelling stops the next renewal and you keep your credits.',
  get active() { return this.enabled && this.signedIn; },
  get credits() { return this.balance ? Math.max(0, this.balance.spendable) : 0; },
  async refresh() {
    let r;
    try { r = await fetch(this.STATUS, { credentials: 'same-origin', cache: 'no-store' }); }
    catch (e) { console.warn('hosted AI status:', e && e.message); return; }
    if (r.status === 404) return;
    const j = await r.json().catch(() => null);
    if (!r.ok || !j || typeof j.enabled !== 'boolean') { console.error('hosted AI status answered ' + r.status + ':', j); return; }
    Object.assign(this, { enabled: j.enabled, signedIn: !!j.signedIn, balance: j.balance || null, grantPaused: !!j.grantPaused, paidOnly: !!j.paidOnly, paused: !!j.paused, pro: !!j.pro, model: '', byoLocked: !!j.byoLocked && !j.paidOnly /* never under paid only (tavc.95) */, firstTurn: !!j.firstTurn, purchases: !!j.purchases,
      trial: j.trial === 'add-card' || j.trial === 'card-used' ? j.trial : null,
      models: Array.isArray(j.models) ? j.models : [], defaultProvider: typeof j.defaultProvider === 'string' ? j.defaultProvider : 'openai' });
    // This read landed the sign-up grant: once per account (the server grants once).
    if (j.granted === true) track('credits_granted', Account.withVia({ plan: 'grant' }));
    // Back from the sign-up trip, with an account or without (Back from the
    // hosted page): the step between try_free_click and account_created that
    // was invisible (tavc.16.14). Once per page.
    if (Account.returned && !Account.reported) {
      Account.reported = true;
      track('sign_up_returned', Account.withVia({ account: !!j.signedIn }));
    }
    Welcome.maybe();
    Paywall.resume();
    Gen.setProvider();
    Gen.emit();
  },
  // One step, or one api.ai ask. A refusal (out of credits, paused, another
  // turn running, signed out) throws with its `hostedCode`, in the server's words.
  // What the chat says when a step fails without the server's own words
  // (beads-tavc.16.18). The route's own timeout is a 504 with JSON
  // {code: 'timeout', error} and its error is shown as it is; the platform's
  // (anything past 300 s) is a 504 that is not JSON, often with
  // x-vercel-error: FUNCTION_INVOCATION_TIMEOUT; only a fetch that rejects,
  // with no response at all, is the network.
  SERVER_TIMEOUT: 'The server took too long on this step, so it was stopped. Send again, or ask for a smaller piece at a time.',
  NETWORK: "Couldn't reach vibeOS: the connection dropped before an answer came back. Check your network and send again.",
  async step(body, { keepalive = false } = {}) {
    let r;
    try {
      r = await fetch(this.GENERATE, {
        method: 'POST', credentials: 'same-origin', keepalive,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
    } catch (e) {
      throw Object.assign(new Error(this.NETWORK), { hostedCode: 'network', cause: e });
    }
    const timedOut = r.status === 504 || /TIMEOUT/.test(r.headers.get('x-vercel-error') || '');
    let j;
    try { j = await jsonOf(r, 'hosted AI'); }
    catch (e) {
      if (!timedOut) throw e;
      track('hosted_refused', { code: 'server-timeout' });
      throw Object.assign(new Error(this.SERVER_TIMEOUT), { hostedCode: 'server-timeout', cause: e });
    }
    // A step answers with what is left to spend after it (the charge itself
    // lands on the server a moment after the reply); the full balance by
    // source is /api/hosted's, read at boot and by Settings.
    if (typeof j.spendable === 'number') { this.balance = Object.assign({}, this.balance, { spendable: j.spendable }); Gen.emit(); }
    if (r.ok && typeof j.credits === 'number') track('credits_spent', { model: j.provider || this.choice });
    if (!r.ok) {
      // needed/spendable from the 402 (beads-tavc.16.31), integers or nothing.
      const n = Number.isInteger(j.needed) ? { needed: j.needed } : {};
      const sp = Number.isInteger(j.spendable) ? { spendable: j.spendable } : {};
      track('hosted_refused', { code: String(j.code || r.status).slice(0, 40), ...n, ...sp });
      throw Object.assign(new Error(j.error || ('hosted AI answered ' + r.status)), { hostedCode: j.code || 'failed', hostedSpendable: sp.spendable });
    }
    return j;
  },
  // Hexclave's hosted checkout for 'pro' or 'topup', back to /app after.
  // `from`: where the button was (card | settings), for subscribe_click / topup_click.
  async checkout(product, from) {
    track(product === 'pro' ? 'subscribe_click' : product === 'trial' ? 'trial_card_click' : 'topup_click', { from });
    let r;
    try {
      r = await fetch('/api/billing/checkout', {
        method: 'POST', credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ product }),
      });
    } catch (e) {
      // No answer at all is status 0 (tavc.16.52).
      track('checkout_failed', { status: 0, product, from });
      throw e;
    }
    // A non-200, or a 200 with no url: the click never reached Stripe (tavc.16.52).
    if (!r.ok) track('checkout_failed', { status: r.status, product, from });
    let j;
    try { j = await jsonOf(r, 'checkout'); }
    catch (e) { if (r.ok) track('checkout_failed', { status: r.status, product, from, no_url: true }); throw e; }
    if (!r.ok || typeof j.url !== 'string') {
      if (r.ok) track('checkout_failed', { status: r.status, product, from, no_url: true });
      throw new Error(j.error || ('checkout answered ' + r.status));
    }
    try { sessionStorage.setItem(CheckoutReturn.FLAG, product); } catch {}
    await leaveFor(j.url);
  },
  // The last 20 metered steps and the plan (/api/billing: no prompt or reply text, ever).
  async usage() {
    const r = await fetch('/api/billing', { credentials: 'same-origin', cache: 'no-store' });
    const j = await jsonOf(r, 'billing');
    if (!r.ok) throw new Error(j.error || ('billing answered ' + r.status));
    if (!Array.isArray(j.usage)) throw new Error('billing answered without a usage list');
    return j;
  },
  // The way it says no to bring-your-own once the free credits are gone.
  refuseByo() {
    track('hosted_refused', { code: 'needs-pro' });
    return Object.assign(new Error(this.PRO_LINE), { hostedCode: 'needs-pro' });
  },
  // A turn that ends holding its lease (the step budget ran out, a tool threw
  // between steps) lets it go, or the next message waits out the 2 min hold.
  // `turn` is the token the last step answered with. keepalive, because the
  // turn that ends in reload_os releases 400 ms before the page goes.
  async release(turn) {
    if (this.liveTurn === turn) this.liveTurn = null;
    try { await this.step({ release: turn }, { keepalive: true }); }
    catch (e) { console.warn('hosted AI: the turn lease was not released (it expires in 2 min):', e.message); }
  },
  // The lease of the turn in flight, for a page that goes away mid-turn (a
  // hand reload, a closed tab): pagehide lets it go, or the next page's first
  // message is refused "another turn is already running" for 2 min.
  liveTurn: null,
  releaseOnLeave() {
    const turn = this.liveTurn;
    if (!turn) return;
    this.liveTurn = null;
    try {
      fetch(this.GENERATE, { method: 'POST', credentials: 'same-origin', keepalive: true,
        headers: { 'content-type': 'application/json' }, body: JSON.stringify({ release: turn }) }).catch(() => {});
    } catch {}
  },
};

/* The login flow (beads-tavc.16.11; pm's final spec, vibeos-writer's copy).
   One connect card in the chat replaces the key modal at every entry point:
   [ Get 500 free credits ] (the sign-up redirect) first, [ Other options ]
   (a pasted key, ChatGPT, Claude Code or Codex) behind it. The composer stays
   typeable but cannot send until something is connected; the text is held
   in sessionStorage across the sign-up round trip and put back, never sent
   by itself. Once anything is connected the card is gone for good. The ui
   (ui/chat.js) paints it from here; this holds the state and the panel. */
const Connect = {
  HELD_KEY: 'vibeos-held-prompt',
  // Hosted AI is paid only (aleks 12-15, tavc.95): no free credits to offer,
  // so the hosted door says Pro and its price, and the sign-up goes on to checkout.
  PAID_COPY: {
    primary: 'Use our AI with Pro',
    under: "$20 a month for 3,000 credits. First, sign up with your email and we'll send you a code.",
    fine: 'Your own key or agent works without an account, for free.',
  },
  get COPY() { return Hosted.paidOnly ? { ...this.FREE_COPY, ...this.PAID_COPY } : this.FREE_COPY; },
  FREE_COPY: {
    title: 'Connect a model to start',
    primary: 'Get 500 free credits',
    // The button goes to our own email-code step (tavc.16.17), so no provider
    // screen to warn about any more; Google and GitHub are its Other options.
    under: "Sign up with your email: we send you a code. No card needed.",
    other: 'Other options',
    fine: "Signed in, your own key or agent needs Pro after the free credits. Signed out, it's always free.",
    leaving: 'Taking you to sign up…',
    booting: 'Linux is still starting, so it will start over when you come back.',
    send: 'Connect to send',
    footer: 'Without an account, your own key or agent is free. A pasted key stays in this browser.',
  },
  get connected() { return Gen.available || RemoteBridge.state === 'connected'; },
  // `from`: where the person came from (send | pill | intro | upsell | settings
  // | banner | other); `pulses` counts asks, so the card can pulse on each.
  from: '', pulses: 0, expanded: false,
  listeners: new Set(),
  on(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); },
  emit(type) { this.listeners.forEach(fn => { try { fn(type); } catch (e) { console.error('Connect listener failed:', e); } }); },
  // Opens (or raises) the chat at the card. Resolves once something connects.
  open(from) {
    if (!this.connected) {
      track('connect_card_shown', { from });
      this.from = from; this.pulses++;
      if (typeof window.__vibeosOpenChat === 'function') window.__vibeosOpenChat();
      this.emit('open');
    }
    return this.whenConnected();
  },
  whenConnected() {
    if (this.connected) return Promise.resolve(true);
    return new Promise(resolve => {
      const check = () => { if (this.connected) { offG(); offR(); resolve(true); } };
      const offG = Gen.on(check), offR = RemoteBridge.on(check);
    });
  },
  // A send with nothing connected: the text stays (held), the card pulses.
  hold(text) {
    track('held_prompt', { has_text: !!text });
    this.keep(text);
    this.open('send');
  },
  keep(text) { try { text ? sessionStorage.setItem(this.HELD_KEY, text) : sessionStorage.removeItem(this.HELD_KEY); } catch {} },
  held() { try { return sessionStorage.getItem(this.HELD_KEY) || ''; } catch { return ''; } },
  // The big button: the redirect, marked so the return knows the door, and so
  // a boot left mid-way is counted as a sign-up (vm_left_booting signup:true).
  signUp(from) {
    try { sessionStorage.setItem('vibeos-left-for-signup', '1'); } catch {}
    // Paid only: the account is the way to Pro, so the return goes on to checkout.
    if (Hosted.paidOnly) try { sessionStorage.setItem(Paywall.AFTER_KEY, 'subscribe'); } catch {}
    Account.trySignUp(from);
  },
  expand() { if (!this.expanded) { this.expanded = true; track('other_options_click'); this.emit('expand'); } },

  // [ Other options ], built into whatever element the card hands it: what
  // the key modal held (connect your agent, ChatGPT, a pasted key), with the
  // same element ids, so a suite or a fork that drives them by id still does.
  buildOptions(root, from = 'card') {
    // Read when a door is pressed, before it connects: a connect repaints the
    // pane and detaches root.
    const source = () => {
      const marked = root.closest('[data-connect-from]');
      return { from: marked ? marked.dataset.connectFrom : from };
    };
    root.innerHTML = `
      <div class="col connect-options">
        <div class="row" style="gap:6px">
          <input type="password" id="keyInput" placeholder="Paste an OpenAI or Anthropic key" autocomplete="off" spellcheck="false" style="flex:1;min-width:0">
          <button type="button" class="btn p sm" id="keySaveBtn">Connect</button>
        </div>
        <button type="button" class="btn sm" id="keyLoginBtn">Log in with ChatGPT</button>
        <div id="keyOAuthSlot"></div>
        <p class="note oauth-error" id="keyOAuthError" hidden style="margin:0;color:var(--no)"></p>
        <button type="button" class="btn sm" id="keyConnectBtn">Connect Claude Code or Codex</button>
        <div class="col" id="keyConnectPanel" hidden>
          <ol class="connect-steps">
            <li><b>Install vibeOS in your agent</b>
              <p class="tiny dimmer">Paste this into your terminal:</p>
              <div class="copy-line"><code class="mono" id="keyConnectCmd"></code><button type="button" class="btn sm" id="keyConnectCopy">Copy</button></div>
            </li>
            <li><b>Open your agent in a folder</b>
              <p class="tiny dimmer">In your project folder (or your home folder) run <code>claude</code>. Cursor and Codex work too.</p>
              <div class="copy-line"><code class="mono" id="keyConnectRun"></code><button type="button" class="btn sm" id="keyConnectRunCopy">Copy</button></div>
            </li>
            <li><b>Ask it something</b>
              <div class="col connect-prompts" id="keyConnectPrompts"></div>
            </li>
          </ol>
          <span class="tiny dimmer" id="keyConnectState"></span>
        </div>
        <p class="note" id="keyConnectError" hidden style="margin:0;color:var(--no)"></p>
        <p class="tiny dimmer" id="connectFooter" style="margin:0"></p>
      </div>`;
    const q = sel => root.querySelector(sel);
    q('#connectFooter').textContent = this.COPY.footer;
    let offBridge = null;
    const done = () => { if (offBridge) offBridge(); };
    q('#keyConnectBtn').onclick = async () => {
      const src = source(), wall = src.from === 'wall';
      let failed = false;
      const fail = reason => { if (wall && !failed) { failed = true; track('hosted_own_key_failed', { at: 'agent', reason }); } };
      track('connect_agent_click', src);
      const btn = q('#keyConnectBtn'), panel = q('#keyConnectPanel'), err = q('#keyConnectError'), cmd = q('#keyConnectCmd'), st = q('#keyConnectState');
      err.hidden = true; btn.disabled = true;
      if (!RemoteBridge.token) {
        const ok = await RemoteBridge.pair();
        if (!ok) { fail('pair'); err.textContent = RemoteBridge.detail || 'pairing is not available here'; err.hidden = false; btn.disabled = false; return; }
      }
      if (RemoteBridge.state !== 'connected') RemoteBridge.pairedFrom = wall ? 'wall' : '';
      cmd.textContent = RemoteBridge.command();
      panel.hidden = false;
      const paint = (state, detail) => {
        if (state === 'error') fail('relay');
        if (RemoteBridge.token) cmd.textContent = RemoteBridge.command();
        st.textContent = state === 'connected' ? (detail || 'an agent') + ' connected'
          : state === 'waiting' ? 'waiting for your agent…'
          : state === 'pairing' ? detail || 'pairing…'
          : state === 'error' ? detail : '';
        if (state === 'connected') { track('key_added', { via: 'mcp', ...src }); AgentActivity.connected('mcp'); done(); }
      };
      offBridge = RemoteBridge.on(paint); paint(RemoteBridge.state, RemoteBridge.detail);
    };
    const copy = (text, btn) => navigator.clipboard.writeText(text).then(
      () => { btn.textContent = 'Copied ✓'; return true; },
      () => { q('#keyConnectState').textContent = 'the browser refused the clipboard — select the text and copy it'; return false; });
    q('#keyConnectCopy').onclick = e => copy(q('#keyConnectCmd').textContent, e.currentTarget);
    q('#keyConnectRun').textContent = CONNECT_RUN_LINE;
    q('#keyConnectRunCopy').onclick = e => copy(CONNECT_RUN_LINE, e.currentTarget);
    for (const { which, text } of CONNECT_PROMPTS) {
      const card = document.createElement('div'), line = document.createElement('span'), btn = document.createElement('button');
      card.className = 'prompt-card'; card.dataset.which = which;
      line.textContent = text;
      btn.type = 'button'; btn.className = 'btn sm'; btn.textContent = 'Copy';
      btn.onclick = async () => track('mcp_prompt_copied', { which, ok: await copy(text, btn) ? 'yes' : 'no' });
      card.append(line, btn);
      q('#keyConnectPrompts').append(card);
    }
    const save = () => {
      const k = q('#keyInput').value.trim();
      if (!k) return;
      const src = source();
      Gen.saveKey(k);
      track('key_added', { via: 'paste', ...src }); AgentActivity.connected('key');
    };
    q('#keySaveBtn').onclick = save;
    q('#keyInput').addEventListener('keydown', e => { if (e.key === 'Enter') save(); });
    q('#keyLoginBtn').onclick = async () => {
      const src = source();
      let stage = 'start';
      track('login_openai_click', src);
      const slot = q('#keyOAuthSlot'), errEl = q('#keyOAuthError'), loginBtn = q('#keyLoginBtn');
      errEl.hidden = true; errEl.textContent = '';
      loginBtn.disabled = true;
      try {
        const flow = await VibeOSOAuth.startOAuthDeviceFlow();
        slot.innerHTML = VibeOSOAuth.renderOAuthPanelHtml({ code: flow.code, url: flow.url, status: 'waiting' });
        VibeOSOAuth.wireOAuthPanel(slot, flow);
        stage = 'poll';
        const tokens = await VibeOSOAuth.pollOAuthUntilComplete(flow.id, {
          sleep: ms => new Promise(r => setTimeout(r, ms)), intervalMs: 5000, fetchImpl: fetch,
          onPoll: result => {
            if (result.status === 'denied') stage = 'denied';
            else if (result.status === 'complete') stage = 'save';
            if (result.status === 'pending') VibeOSOAuth.updateOAuthPanelStatus(slot, flow, 'polling');
            else if (result.status === 'complete') VibeOSOAuth.updateOAuthPanelStatus(slot, flow, 'complete');
          },
        });
        Gen.saveOAuth(tokens);
        track('key_added', { via: 'codex', ...src });
        AgentActivity.connected('key');
      } catch (e) {
        // A bucket, never the provider's words.
        if (src.from === 'wall') track('hosted_own_key_failed', { at: 'codex', reason: e && e.message === 'authorization timed out' ? 'timeout' : stage });
        const statusEl = slot.querySelector('#oauthPanel .oauth-status');
        if (statusEl) statusEl.textContent = (e && e.message) || 'authorization failed';
        errEl.textContent = (e && e.message) || 'authorization failed';
        errEl.hidden = false;
        loginBtn.disabled = false;
      }
    };
    return done;
  },
};

/* Back from the sign-up (beads-tavc.16.11 S4): the chat opens, a line says
   what happened, and a new account gets confetti (the ui's, skipped under
   reduced motion). The held text is back in the box, not sent. Once. */
const Welcome = {
  shown: false,
  trialBack: false,
  maybe() {
    this.maybeTrialBack();
    if (this.shown || !Account.returned || !Hosted.signedIn) return;
    // The ui is not up yet: boot.js calls this again once the chat can open.
    if (typeof window.__vibeosOpenChat !== 'function') return;
    this.shown = true;
    const fresh = Account.returned === 'new';
    window.__vibeosOpenChat();
    const trial = fresh && Hosted.trial === 'add-card';
    Chat.line(trial ? "You're in! " + Hosted.TRIAL_LINE
      : fresh && Hosted.paidOnly ? (Hosted.pro ? "You're in, with Pro. Try asking for an app." : "You're in! To use our AI, subscribe to Pro: $20 a month for 3,000 credits. Your own key or agent works for free.")
      : fresh ? "You're in! You have 500 free credits. Try asking for an app." : `Welcome back! You have ${Hosted.credits} credits.`);
    if (fresh) track('credits_welcome_shown', trial ? { trial: 'add-card' } : {});
    if (trial) Paywall.open('trial');
    Connect.emit(fresh ? 'welcome' : 'welcome-back');
  },
  // Back from the card trial's Stripe page (/app?billing=trial, 16.35): the
  // credits land by webhook a moment later, so say so and read again in 5 s.
  maybeTrialBack() {
    if (this.trialBack || !/[?&]billing=trial(&|$)/.test(location.search) || !Hosted.signedIn) return;
    if (typeof window.__vibeosOpenChat !== 'function') return;
    this.trialBack = true;
    const url = new URL(location.href);
    url.searchParams.delete('billing');
    history.replaceState(history.state, '', url.pathname + url.search + url.hash);
    track('trial_card_returned', { trial: Hosted.trial || 'none' });
    window.__vibeosOpenChat();
    Chat.line(Hosted.trial === 'card-used' ? Hosted.TRIAL_USED_LINE : Hosted.TRIAL_BACK_LINE);
    setTimeout(() => Hosted.refresh(), 5000);
  },
};

/* The paywall: the only modal (beads-tavc.16.11 S7), Subscribe only — no
   top-up anywhere. It opens on a send at 0 credits (or bring-your-own locked
   at 0, the 16.1 rule) and from the menubar's [ Unlock MCP ✨Pro ]. "Coming
   soon" is the honest state of own MCP servers until they ship. Signed out,
   Subscribe goes through sign-up first and on to checkout on the way back. */
const Paywall = {
  AFTER_KEY: 'vibeos-after-signup',
  // Signed out, Subscribe is a sign-up first (beads-tavc.16.25): every outside
  // subscribe click was signed out and landed on a page about free credits
  // with nothing about Pro, so the button says so and the page is told why.
  // Echo's lines (vibeos-writer).
  SIGNUP: '/auth/email?next=/app&for=pro',
  FREE_COPY: {
    signedOut: 'Create a free account to subscribe',
    accountFirst: 'You need a free account to subscribe. It comes with 500 free credits.',
  },
  // Paid only (tavc.95): the account carries no credits of its own.
  PAID_COPY: {
    signedOut: 'Create an account to subscribe',
    accountFirst: 'You need an account to subscribe. We send you a code by email.',
    hardTitle: 'Our AI needs Pro',
  },
  get COPY() { return Hosted.paidOnly ? { ...this.FREE_COPY, ...this.PAID_COPY } : this.FREE_COPY; },
  el: null,
  open(reason) {
    if (this.el) return;
    track('paywall_shown', { reason });
    const overlay = document.createElement('div');
    overlay.className = 'paywall-overlay key-modal-overlay';
    overlay.innerHTML = `
      <div class="key-modal paywall" role="dialog" aria-modal="true" aria-labelledby="paywallTitle">
        <h2 id="paywallTitle">Keep going with Pro</h2>
        <p class="small" id="paywallPrice" style="margin:0"></p>
        <p class="small" id="paywallMcp" style="margin:0"></p>
        <p class="tiny dimmer" id="paywallFree" style="margin:0"></p>
        <div class="row" style="gap:8px">
          <button type="button" class="btn p" id="paywallSubscribe">Subscribe</button>
          <button type="button" class="btn" id="paywallNotNow">Not now</button>
        </div>
        <p class="tiny dimmer" id="paywallAccount" hidden style="margin:0"></p>
        <p class="tiny dimmer" id="paywallSoon" hidden style="margin:0">Pro opens soon. Until then your own key or agent keeps working without an account.</p>
        <p class="tiny dimmer" id="paywallFinal" style="margin:0"></p>
        <p class="note no" id="paywallErr" hidden style="margin:0"></p>
      </div>`;
    const q = sel => overlay.querySelector(sel);
    q('#paywallPrice').textContent = '$20 a month · 3,000 credits every month · unused credits roll over';
    q('#paywallMcp').textContent = 'Your own MCP servers in vibeOS: coming soon, included in Pro.';
    q('#paywallFree').textContent = 'Connecting Claude Code or Codex without an account stays free.';
    q('#paywallFinal').textContent = Hosted.FINAL_LINE;
    // The card trial leads when this account is owed its free credits (16.35).
    if (Hosted.signedIn && Hosted.trial) {
      const t = document.createElement('div');
      t.className = 'paywall-trial';
      t.innerHTML = '<p class="small" id="paywallTrialLine" style="margin:0 0 6px"></p><button type="button" class="btn p" id="paywallTrial"></button>';
      t.querySelector('#paywallTrialLine').textContent = Hosted.trial === 'add-card' ? Hosted.TRIAL_LINE : Hosted.TRIAL_USED_LINE;
      const go = t.querySelector('#paywallTrial');
      if (Hosted.trial === 'add-card') {
        go.textContent = Hosted.TRIAL_BUTTON;
        go.onclick = async () => {
          try { await Hosted.checkout('trial', reason === 'trial' ? 'welcome' : 'paywall'); }
          catch (e) { q('#paywallErr').textContent = e.message; q('#paywallErr').hidden = false; }
        };
        q('#paywallSubscribe').classList.remove('p');
      } else go.remove();
      q('#paywallTitle').textContent = Hosted.trial === 'add-card' ? 'Get your free credits' : 'Keep going with Pro';
      q('#paywallTitle').after(t);
    }
    if (reason === 'hard_paywall') {
      q('#paywallTitle').textContent = this.COPY.hardTitle || 'Keep going with Pro';
      // The other two ways on, as a button (tavc.95): Settings › Model holds
      // the pasted key, ChatGPT and connecting your agent.
      const own = document.createElement('button');
      own.type = 'button'; own.className = 'btn'; own.id = 'paywallOwnKey';
      own.textContent = 'Use my own key or agent';
      own.onclick = () => {
        track('hosted_own_key_click', { code: 'hard-paywall' });
        close();
        try { openSettings('model'); } catch (e) { console.error('paywall: Settings › Model did not open:', e); }
      };
      q('#paywallNotNow').before(own);
    }
    // The MCP line leads when the menubar's Unlock MCP opened it.
    if (reason === 'menubar') q('#paywallTitle').after(q('#paywallMcp'));
    if (!Hosted.signedIn) {
      q('#paywallSubscribe').textContent = this.COPY.signedOut;
      q('#paywallAccount').textContent = this.COPY.accountFirst;
      q('#paywallAccount').hidden = false;
    }
    if (!Hosted.purchases) { q('#paywallSubscribe').hidden = true; q('#paywallAccount').hidden = true; q('#paywallSoon').hidden = false; q('#paywallFinal').hidden = true; }
    const close = () => { document.removeEventListener('keydown', onKey); overlay.remove(); this.el = null; };
    const onKey = e => { if (e.key === 'Escape') close(); };
    document.addEventListener('keydown', onKey);
    q('#paywallNotNow').onclick = close;
    q('#paywallSubscribe').onclick = async () => {
      const from = reason === 'menubar' ? 'menubar' : 'paywall';
      if (!Hosted.signedIn) {
        track('subscribe_click', { from });
        try { sessionStorage.setItem(this.AFTER_KEY, 'subscribe'); } catch {}
        // Our own hop: the leave-page guard must not ask (Account.trySignUp).
        if (!Chat.running) window.__vibeosIntentionalUnload = true;
        leaveFor(this.SIGNUP);
        return;
      }
      try { await Hosted.checkout('pro', from); }
      catch (e) { q('#paywallErr').textContent = e.message; q('#paywallErr').hidden = false; }
    };
    document.body.appendChild(overlay);
    this.el = overlay;
    const trialBtn = q('#paywallTrial');
    if (trialBtn) trialBtn.focus();
    else q('#paywallSubscribe').hidden || q('#paywallNotNow').focus();
  },
  // Back from a sign-up that Subscribe started: straight on to checkout.
  resume() {
    let after = null;
    try { after = sessionStorage.getItem(this.AFTER_KEY); sessionStorage.removeItem(this.AFTER_KEY); } catch {}
    if (after === 'subscribe' && Hosted.signedIn && Hosted.purchases && !Hosted.pro) {
      Hosted.checkout('pro', 'paywall').catch(e => console.warn('checkout after sign-up:', e.message));
      return true;
    }
    return false;
  },
};

const Gen = {
  available: false,
  token: (location.hash.match(/token=([^&]+)/) || [])[1] || '',
  key: '', provider: '', model: '', viaServer: false,

  // Which model aliases a ChatGPT account can reach is not knowable from here,
  // so this is settable rather than guessed. Empty means "whatever the server
  // defaults to".
  codexModel: '',
  loadCodexModel() {
    try { this.codexModel = localStorage.getItem('vibeos-codex-model') || ''; } catch {}
    return this.codexModel;
  },
  saveCodexModel(id) {
    this.codexModel = (id || '').trim();
    try {
      this.codexModel ? localStorage.setItem('vibeos-codex-model', this.codexModel)
                      : localStorage.removeItem('vibeos-codex-model');
    } catch {}
    this.setProvider();
  },
  oauth: null,

  // Both Anthropic and OpenAI send CORS headers, so a hosted page can call
  // them directly with the user's OWN key. No key ever ships with the app.
  // ChatGPT Codex OAuth is stored locally and proxied through vibeos.sh.
  loadKey() {
    try { this.key = localStorage.getItem('vibeos-key') || ''; } catch {}
    this.loadCodexModel();
    try { this.oauth = VibeOSOAuth.loadOAuthSession(); } catch { this.oauth = null; }
    this.setProvider();
    return this.key;
  },
  // Who is told when the model changes: the dock (an app that needs ai is
  // greyed until one is connected), a blocked window waiting for one, the
  // Capabilities pane. Announced from setProvider when anything a reader
  // can see changed, the way VM.on announces the machine.
  listeners: new Set(),
  on(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); },
  emit() { this.listeners.forEach(fn => { try { fn(this); } catch (e) { console.error('Gen listener failed:', e); } }); },
  setProvider() {
    const was = `${this.available}|${this.provider}|${this.model}|${this.viaServer}`;
    this._setProvider();
    if (was !== `${this.available}|${this.provider}|${this.model}|${this.viaServer}`) this.emit();
  },
  _setProvider() {
    if (this.viaServer) {
      this.available = true;
      return;
    }
    if (Hosted.active && Hosted.preferred) return this._setHosted();
    if (this.key) {
      this.provider = this.key.startsWith('sk-ant-') ? 'anthropic' : 'openai';
      this.model = this.provider === 'anthropic' ? 'claude-sonnet-5'
                 : this.provider === 'openai' ? 'gpt-5.6' : '';   // terra is the Codex model; a plain key gets plain 5.6
      this.available = !!this.provider;
      return;
    }
    if (this.oauth?.accessToken && this.oauth?.accountId) {
      this.provider = 'openai-codex';
      this.model = this.codexModel || VibeOSOAuth.CODEX_MODEL;
      this.available = true;
      return;
    }
    if (Hosted.active) return this._setHosted();
    this.provider = '';
    this.model = '';
    this.available = false;
  },
  _setHosted() {
    this.provider = 'hosted';
    this.model = Hosted.chosen ? Hosted.chosen.id.replace(/^[a-z]+\//, '') : '';
    this.available = true;
  },
  // A model an app can call: a pasted key or a ChatGPT login — the page
  // posts to the provider itself (or to the codex proxy). The local demo
  // server's /api/generate takes a prompt and answers a module, so it is
  // not one. CAP.supports.ai reads this.
  get forApps() { return this.available && !this.viaServer; },
  saveKey(k) {
    this.key = (k || '').trim();
    try { k ? localStorage.setItem('vibeos-key', this.key) : localStorage.removeItem('vibeos-key'); } catch {}
    this.setProvider();
  },
  saveOAuth(session) {
    this.oauth = session ? VibeOSOAuth.saveOAuthSession(session) : (VibeOSOAuth.clearOAuthSession(), null);
    this.setProvider();
  },
  async ensureOAuthFresh() {
    if (!this.oauth) return null;
    this.oauth = await VibeOSOAuth.ensureFreshOAuthSession(this.oauth);
    this.setProvider();
    return this.oauth;
  },
  // Every "connect a model" in the desktop — the no-model pill, the chat
  // intro, an app's upsell, Settings' Add a key, a send with nothing
  // connected — opens the chat at the connect card (beads-tavc.16.11). The
  // key modal that used to pop up here is gone: it came back on every
  // no-model send and again after it failed. The name stays because forks
  // and apps call it; it resolves once something is connected.
  askForKey({ from } = {}) {
    return Connect.open(from || 'other');
  },

  // A local demo server holding a key answers /api/health; vibeos.sh and the
  // static mirror have no such route, and the browser logs a 404 for a fetch
  // whatever the code catches. So the probe runs only when something says a
  // server is there — localStorage vibeos-server, or ?server=1 — else BYO key.
  serverWanted() {
    try { if (localStorage.getItem('vibeos-server')) return true; } catch {}
    try { return new URLSearchParams(location.search).get('server') === '1'; } catch { return false; }
  },
  async probe() {
    if (this.serverWanted()) {
      try {
        // Bounded (beads-tavc.13.7.4): a server that never answered held the
        // whole boot here; now it is a named miss and the browser key is used.
        const r = await fetch('/api/health', { headers: { 'ngrok-skip-browser-warning': '1' }, signal: AbortSignal.timeout(15000) });
        if (r.ok) {
          const j = await r.json();
          if (j.keyed) { this.viaServer = true; this.model = j.model; this.available = true; return true; }
        }
      } catch (e) {
        if (e.name === 'TimeoutError') recoveryBar('The agent server did not answer, so the browser key is used.', '/api/health did not answer in 15 s');
      }
    }
    this.loadKey();
    // Not awaited: a signed-in person's hosted model arrives a beat after
    // the boot, announced through Gen.on like any other model change.
    void Hosted.refresh();
    return this.available;
  },

  // steer: the tool loop's drain (Chat.drain), passed through untouched — a
  // one-shot completion has no steps to hand a queued message to, so only the
  // agent loop below reads it.
  async generate(prompt, history, onStatus, images, steer) {
    if (this.viaServer) {
      // The local demo server takes a prompt string and nothing else; dropping
      // the image here would send text that talks about a screenshot it lost.
      if (images && images.length) throw new Error('the local server does not accept images');
      const r = await fetch('/api/generate', {
        method: 'POST',
        headers: Object.assign({ 'content-type': 'application/json', 'ngrok-skip-browser-warning': '1' },
                               this.token ? { 'x-demo-token': this.token } : {}),
        body: JSON.stringify({ prompt, history }),
      });
      const j = await jsonOf(r, 'server');
      if (!r.ok) throw new Error(j.error || ('server returned ' + r.status));
      return j.source;
    }
    if (this.key && this.provider !== 'hosted') {
      const url = this.provider === 'anthropic'
        ? 'https://api.anthropic.com/v1/messages'
        : 'https://api.openai.com/v1/chat/completions';
      const headers = this.provider === 'anthropic'
        ? { 'content-type': 'application/json', 'x-api-key': this.key,
            'anthropic-version': '2023-06-01', 'anthropic-dangerous-direct-browser-access': 'true' }
        : { 'content-type': 'application/json', authorization: 'Bearer ' + this.key };
      const user = { role: 'user', content: Agent.userContent(this.provider, prompt, images) };
      const payload = this.provider === 'anthropic'
        ? { model: this.model, max_tokens: 2000, system: withSkills(forImage(PASTE_KEY_SYSTEM_PROMPT)),
            messages: [...historyWindow(history), user] }
        : { model: this.model, max_completion_tokens: 2000,
            messages: [{ role: 'system', content: withSkills(forImage(PASTE_KEY_SYSTEM_PROMPT)) },
                       ...historyWindow(history), user] };

      const r = await providerFetch(this.provider, url, { method: 'POST', headers, body: JSON.stringify(payload) });
      const j = await jsonOf(r, this.provider);
      if (!r.ok) throw providerError(this.provider, r, j, true);
      let src = this.provider === 'anthropic'
        ? (j.content || []).filter(b => b.type === 'text').map(b => b.text).join('').trim()
        : ((j.choices || [{}])[0].message || {}).content.trim();
      if (src.startsWith('```')) src = src.split('\n').slice(1).join('\n').replace(/```\s*$/, '').trim();
      return src;
    }
    if (this.oauth || this.provider === 'hosted') return Agent.run(prompt, history, onStatus, images, steer);
    throw new Error('no model configured');
  },

  /* One plain completion for a window app (api.ai.generate): no tools, not
     the app-builder prompt — the app's own system line, or a one-line
     default. images are data urls (a canvas frame); json: true asks for one
     JSON object and returns it parsed, a reply that does not parse throws
     naming its first 120 characters. Every provider error is the provider's
     own words with its status. The local demo server has no such route and
     answers modules, so it is not a model here. */
  ASK_SYSTEM: 'You answer for a small app running on a desktop; answer only what is asked.',
  ASK_MAX_TOKENS: 1000, ASK_TOKENS_CAP: 4000,
  async ask(opts) {
    if (!opts || typeof opts !== 'object') throw new Error('ask: pass { prompt, system, images, json, maxTokens }');
    const { prompt, json = false } = opts;
    if (typeof prompt !== 'string' || !prompt.trim()) throw new Error('ask: prompt must be a non-empty string');
    if (opts.system !== undefined && (typeof opts.system !== 'string' || !opts.system.trim())) throw new Error('ask: system must be a non-empty string; leave it out for the default');
    if (opts.images !== undefined && !Array.isArray(opts.images)) throw new Error('ask: images must be an array of data urls, got ' + (typeof opts.images === 'string' ? 'a string — wrap it: images: [dataUrl]' : typeof opts.images));
    if (opts.maxTokens !== undefined && (!Number.isInteger(opts.maxTokens) || opts.maxTokens <= 0)) throw new Error('ask: maxTokens must be a positive integer');
    const maxTokens = Math.min(opts.maxTokens || this.ASK_MAX_TOKENS, this.ASK_TOKENS_CAP);
    const images = (opts.images || []).map(askImage);
    const system = (opts.system !== undefined ? opts.system : this.ASK_SYSTEM) + (json ? '\nReply with exactly one JSON object and nothing else: no prose, no code fence.' : '');
    // The tab's own model wins; with none, the connected agent's model
    // through vibeos-mcp (MCP sampling) when its client declared it. An
    // agent whose client cannot sample is named in the refusal, so the app
    // and the upsell say why instead of "no model connected".
    if (!this.forApps && !this.viaAgent) throw new Error(RemoteBridge.state === 'connected' ? samplingRefusal(RemoteBridge.agentName) : 'no model connected');
    if (Hosted.byoLocked && this.provider !== 'hosted') throw Hosted.refuseByo();
    const provider = this.forApps ? this.provider : 'mcp-sampling';
    let text;
    try {
      text = provider === 'anthropic' ? await this.askAnthropic(system, prompt, images, maxTokens)
           : provider === 'openai' ? await this.askOpenAI(system, prompt, images, maxTokens)
           : provider === 'openai-codex' ? await this.askCodex(system, prompt, images, maxTokens)
           : provider === 'hosted' ? await this.askHosted(system, prompt, images, maxTokens)
           : provider === 'mcp-sampling' ? await this.askAgent(system, prompt, images, maxTokens, json)
           : (() => { throw new Error('no model connected'); })();
    } catch (e) {
      track('app_ai_call', { provider, images: images.length, ok: false });
      throw e;
    }
    track('app_ai_call', { provider, images: images.length, ok: true });
    if (!json) return text;
    let body = text.trim();
    if (body.startsWith('```')) body = body.split('\n').slice(1).join('\n').replace(/```\s*$/, '').trim();
    try { return JSON.parse(body); }
    catch { throw new Error('the model did not answer with JSON: ' + text.trim().slice(0, 120)); }
  },
  async askAnthropic(system, prompt, images, maxTokens) {
    const r = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': this.key,
                 'anthropic-version': '2023-06-01', 'anthropic-dangerous-direct-browser-access': 'true' },
      body: JSON.stringify({ model: this.model, max_tokens: maxTokens, system,
        messages: [{ role: 'user', content: Agent.userContent('anthropic', prompt, images) }] }),
    });
    const j = await jsonOf(r, 'anthropic');
    if (!r.ok) throw new Error(`anthropic ${r.status}: ${j.error?.message || 'request failed'}`);
    if (j.stop_reason === 'max_tokens') throw new Error(`the reply was cut off at maxTokens (${maxTokens})`);
    return (j.content || []).filter(b => b.type === 'text').map(b => b.text).join('');
  },
  // /v1/responses, as the agent (stepOpenAI): chat completions is what
  // gpt-6-astra refuses, and the input_image part is the same shape.
  async askOpenAI(system, prompt, images, maxTokens) {
    const r = await fetch('https://api.openai.com/v1/responses', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + this.key },
      body: JSON.stringify({ model: this.model, max_output_tokens: maxTokens, store: false, instructions: system,
        input: [{ role: 'user', content: Agent.userContent('responses', prompt, images) }] }),
    });
    const j = await jsonOf(r, 'openai');
    if (!r.ok) throw new Error(`openai ${r.status}: ${j.error?.message || 'request failed'}`);
    if (j.status === 'incomplete' && j.incomplete_details?.reason === 'max_output_tokens') throw new Error(`the reply was cut off at maxTokens (${maxTokens})`);
    if (!Array.isArray(j.output)) throw new Error('openai answered with no output items (status ' + j.status + ')');
    return j.output.filter(o => o.type === 'message').flatMap(o => o.content || []).filter(c => c.type === 'output_text').map(c => c.text).join('');
  },
  // The connected agent's model, through vibeos-mcp: the package answers an
  // {ask} frame with sampling/createMessage on its client. json rides along
  // (the package appends its own "JSON only" line); the parse is the tab's.
  async askAgent(system, prompt, images, maxTokens, json) {
    return RemoteBridge.ask({ prompt, images: images.map(i => ({ mime: i.mediaType, base64: i.data })), json, system, maxTokens });
  },
  // A model an app can call through the connected agent: paired, and its
  // MCP client declared the sampling capability (the want frame says).
  get viaAgent() { return RemoteBridge.state === 'connected' && RemoteBridge.sampling; },
  samplingRefusal(agent) { return samplingRefusal(agent); },
  // Hosted AI with { ask }: one metered step, no tools, answered { text }.
  async askHosted(system, prompt, images, maxTokens) {
    const j = await Hosted.step({ provider: Hosted.choice, ask: { system, maxTokens }, messages: [{ role: 'user', content: Agent.userContent('sdk', prompt, images) }] });
    if (typeof j.text !== 'string') throw new Error('hosted AI answered with no text');
    return j.text;
  },
  // The codex proxy (app/api/openai/generate) with { ask }: the route runs
  // the same generateText with no tools and this system, and answers { text }.
  async askCodex(system, prompt, images, maxTokens) {
    const j = await Agent.callServer(Object.assign(
      { ask: { system, maxTokens }, messages: [{ role: 'user', content: Agent.userContent('sdk', prompt, images) }] },
      this.codexModel ? { model: this.codexModel } : {}));
    if (typeof j.text !== 'string') throw new Error('the codex proxy answered with no text');
    return j.text;
  },
  /* Image generation, two ways. A pasted OpenAI key posts to the Images API
     from the page (gpt-image-1; measured 2026-10-05: 67 s for one low-quality
     1024x1024). A ChatGPT login posts to /api/openai/images/<op>, which
     forwards to the codex backend's own images endpoints (gpt-image-2, the
     plan's daily imagegen allowance; measured 31–138 s, and the size asked
     for is not always honoured — the reply's own size is returned). A Free plan is
     refused by the backend, in its words. Neither is quick, so both have a
     long deadline and the portal shows elapsed time against IMAGE_ETA. */
  IMAGE_MODEL: 'gpt-image-1',
  CODEX_IMAGE_MODEL: 'gpt-image-2',
  IMAGE_SIZES: ['1024x1024', '1536x1024', '1024x1536'],
  IMAGE_TIMEOUT_MS: 240000,
  _imageInflight: null,
  get imageVia() {
    if (this.viaServer) return '';
    if (this.provider === 'openai' && this.key) return 'key';
    if (this.provider === 'openai-codex' && this.oauth?.accessToken && this.oauth?.accountId) return 'codex';
    return '';
  },
  get forImageGen() { return !!this.imageVia; },
  // What a person should expect to wait, and what it costs them.
  get IMAGE_ETA() { return this.imageVia === 'codex' ? 'usually 1–2 min' : 'usually about a minute'; },
  imageCostHint() {
    return this.imageVia === 'codex'
      ? 'uses your ChatGPT plan’s daily image allowance (gpt-image-2)'
      : '~$0.01–0.04 per image (gpt-image-1, billed by OpenAI)';
  },
  imageRefusal() {
    if (this.forImageGen) return '';
    if (this.provider === 'anthropic') return 'Image generation uses OpenAI. Sign in with ChatGPT or paste an OpenAI API key in Settings › Model.';
    if (this.viaServer) return 'Image generation needs a ChatGPT sign-in or an OpenAI API key in this browser (the demo server is not supported).';
    return 'Sign in with ChatGPT or paste an OpenAI API key in Settings › Model to generate portal images.';
  },
  closestImageSize(width, height) {
    const w = Math.max(64, Math.round(width || 512));
    const h = Math.max(64, Math.round(height || 512));
    const r = w / h;
    if (r > 1.15) return '1536x1024';
    if (r < 0.87) return '1024x1536';
    return '1024x1024';
  },
  async askImage(opts) {
    if (!opts || typeof opts !== 'object') throw new Error('askImage: pass { prompt, size?, inputImage? }');
    const prompt = typeof opts.prompt === 'string' ? opts.prompt.trim() : '';
    if (!prompt) throw new Error('askImage: prompt must be a non-empty string');
    const via = this.imageVia;
    if (!via) throw new Error(this.imageRefusal() || 'image generation unavailable');
    let size = opts.size;
    if (size !== undefined && !this.IMAGE_SIZES.includes(size)) {
      throw new Error('askImage: size must be one of ' + this.IMAGE_SIZES.join(', '));
    }
    if (!size) size = this.closestImageSize(opts.width, opts.height);
    const dedupe = size + '\0' + prompt.slice(0, 240);
    if (this._imageInflight === dedupe) throw new Error('this image is already generating — wait for it to finish');
    if (this._imageInflight) throw new Error('another image is generating — wait for it to finish');
    this._imageInflight = dedupe;
    const inputImage = opts.inputImage ? askImage(opts.inputImage).dataUrl : null;
    const signal = AbortSignal.timeout(this.IMAGE_TIMEOUT_MS);
    try {
      const out = via === 'codex'
        ? await this._codexImage(prompt, size, inputImage, signal)
        : inputImage
          ? await this._openaiImageEdit(prompt, size, inputImage, signal)
          : await this._openaiImageGenerate(prompt, size, signal);
      track('app_image_call', { size, via, ok: true });
      return Object.assign({ size }, out, { asked: size });
    } catch (e) {
      track('app_image_call', { size, via, ok: false });
      if (e?.name === 'TimeoutError') throw new Error('no image after ' + Math.round(this.IMAGE_TIMEOUT_MS / 1000) + ' s — the ' + (via === 'codex' ? 'ChatGPT' : 'OpenAI') + ' images backend did not answer; try again');
      throw e;
    } finally {
      if (this._imageInflight === dedupe) this._imageInflight = null;
    }
  },
  // gpt-image-* always answers b64_json and refuses response_format
  // ("Unknown parameter: 'response_format'", measured 2026-10-05).
  async _openaiImageGenerate(prompt, size, signal) {
    const r = await fetch('https://api.openai.com/v1/images/generations', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + this.key },
      body: JSON.stringify({ model: this.IMAGE_MODEL, prompt, n: 1, size }),
      signal,
    });
    return parseImageResponse(r, 'openai images');
  },
  async _openaiImageEdit(prompt, size, dataUrl, signal) {
    const blob = dataUrlToBlob(dataUrl);
    const fd = new FormData();
    fd.append('model', this.IMAGE_MODEL);
    fd.append('prompt', prompt);
    fd.append('n', '1');
    fd.append('size', size);
    fd.append('image', blob, 'portal.png');
    const r = await fetch('https://api.openai.com/v1/images/edits', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + this.key },
      body: fd,
      signal,
    });
    return parseImageResponse(r, 'openai images');
  },
  // Low quality: the measured 107 s was low, and every image spends the
  // plan's daily allowance.
  async _codexImage(prompt, size, inputImage, signal) {
    await this.ensureOAuthFresh();
    const auth = VibeOSOAuth.oauthAuthHeaders(this.oauth);
    if (!auth) throw new Error('no ChatGPT session — sign in again in Settings › Model');
    const op = inputImage ? 'edits' : 'generations';
    const r = await fetch('/api/openai/images/' + op, {
      method: 'POST',
      headers: Object.assign({ 'content-type': 'application/json' }, auth),
      body: JSON.stringify(inputImage ? { prompt, images: [inputImage] } : { prompt, size, quality: 'low' }),
      signal,
    });
    const out = await parseImageResponse(r, 'chatgpt images');
    const used = Number(r.headers.get('x-codex-primary-used-percent'));
    if (r.headers.has('x-codex-primary-used-percent') && Number.isFinite(used)) out.allowanceUsedPercent = used;
    return out;
  },
};

// Status and the backend's own words on a failure: a JSON error, a FastAPI
// detail, or a text body (Cloudflare's "error code: 1010").
async function parseImageResponse(r, label) {
  const text = await r.text();
  let j = null;
  try { j = JSON.parse(text); } catch {}
  if (!r.ok) {
    const d = j?.detail;
    const msg = j?.error?.message || j?.error?.code || (typeof j?.error === 'string' ? j.error : '')
      || (typeof d === 'string' ? d : d?.message) || j?.message || text.trim().slice(0, 200) || 'request failed';
    if (/moderation|safety system|content policy/i.test(String(msg))) throw new Error('the image was refused by content moderation — try a different topic');
    throw Object.assign(new Error(label + ' ' + r.status + ': ' + msg), { status: r.status });
  }
  const b64 = j?.data?.[0]?.b64_json;
  if (!b64) throw new Error(label + ' answered with no image data');
  const format = j.output_format === 'jpeg' || j.output_format === 'webp' ? j.output_format : 'png';
  const revised = j.data[0].revised_prompt;
  return Object.assign(
    { dataUrl: 'data:image/' + format + ';base64,' + b64, revisedPrompt: typeof revised === 'string' ? revised : undefined },
    typeof j.size === 'string' && /^\d+x\d+$/.test(j.size) ? { size: j.size } : {});
}

function dataUrlToBlob(dataUrl) {
  const m = String(dataUrl).match(/^data:([^;]+);base64,(.+)$/);
  if (!m) throw new Error('inputImage must be a base64 data url');
  const bin = atob(m[2]);
  const u8 = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
  return new Blob([u8], { type: m[1] || 'image/png' });
}

// One picture for Gen.ask, from a data url string or { dataUrl }: the three
// transport shapes (Agent.userContent) want the media type and the bare
// base64 as well, and an app has only the url a canvas gave it.
function askImage(img) {
  const dataUrl = typeof img === 'string' ? img : img && img.dataUrl;
  const m = typeof dataUrl === 'string' && dataUrl.match(/^data:(image\/(?:jpeg|png|webp|gif));base64,([A-Za-z0-9+/=]+)$/);
  if (!m) throw new Error('ask: each image must be a base64 data url of a jpeg, png, webp or gif (canvas.toDataURL), got ' + (typeof dataUrl === 'string' ? dataUrl.slice(0, 40) : typeof dataUrl));
  return { dataUrl, mediaType: m[1], data: m[2] };
}

// The package's own words when its client cannot sample (vibeos-mcp
// answerAsk), so the tab says the same thing before any frame goes out.
function samplingRefusal(agent) {
  return 'the connected MCP client (' + (agent || 'unknown') + ') does not support sampling, so it cannot power apps; connect a model in Settings';
}

// Paste-key path only — talks to the provider directly with one-shot codegen.
// The prompts describe the BusyBox shell; swap that line for whatever is booted.
/* ---------- the desktop's own appearance ------------------------------

   A theme is a rule in system/os.css, not a tool: the default palette is
   :root and every other theme is a [data-theme="<id>"] block with a header
   comment on the line before it. The kernel keeps one string — which id is
   on — as data-theme on <html> and in localStorage. The agent has root on
   os.css, so a new look is an edit to that file, and the pane lists whatever
   the loaded stylesheet defines. Nothing here paints a value: a stored id
   the css no longer defines is dropped and said, never fabricated.
   -------------------------------------------------------------------- */

const THEME_ID = /^[a-z0-9-]{1,40}$/;
const THEME_HEADER = /\/\*\s*@theme\s+([^\s:]+)\s*:\s*([^\n]*?)\s*\*\//g;
const THEME_BLOCK = /(^|\n)[ \t]*\[data-theme="([^"\n]*)"\][ \t]*\{/g;

// Every theme the css defines, from its text: [{ id, title, summary, root,
// line, tokens }]. A header (/* @theme <id>: <Title> — <summary> */) must be
// followed, after whitespace, by :root { or [data-theme="<id>"] {; a
// [data-theme] block starting a line must be preceded by its header; the
// default is the one on :root, and there is exactly one. Each violation is
// an error naming the line — a theme the pane silently lacks is worse.
function parseThemes(css) {
  if (typeof css !== 'string') throw new Error('parseThemes needs the stylesheet text');
  const lineOf = i => css.slice(0, i).split('\n').length;
  const themes = [];
  const blockAt = new Map();
  for (const m of css.matchAll(THEME_HEADER)) {
    const line = lineOf(m.index);
    const id = m[1];
    if (!THEME_ID.test(id)) throw new Error(`os.css line ${line}: @theme id "${id}" must be lowercase letters, digits and dashes`);
    const dash = m[2].indexOf('—');
    if (dash === -1) throw new Error(`os.css line ${line}: @theme ${id} needs "<Title> — <summary>" after the colon`);
    const title = m[2].slice(0, dash).trim(), summary = m[2].slice(dash + 1).trim();
    if (!title) throw new Error(`os.css line ${line}: @theme ${id} has no title`);
    if (themes.some(t => t.id === id)) throw new Error(`os.css line ${line}: @theme ${id} is defined twice`);
    const rest = css.slice(m.index + m[0].length);
    const open = rest.match(/^\s*(:root|\[data-theme="([^"\n]*)"\])\s*\{/);
    if (!open) throw new Error(`os.css line ${line}: @theme ${id} has no :root { or [data-theme="${id}"] { block right after it`);
    const root = open[1] === ':root';
    if (!root && open[2] !== id) throw new Error(`os.css line ${line}: @theme ${id} is followed by a [data-theme="${open[2]}"] block`);
    const bodyStart = m.index + m[0].length + open[0].length;
    const close = css.indexOf('}', bodyStart);
    if (close === -1) throw new Error(`os.css line ${line}: the block of @theme ${id} never closes`);
    const tokens = {};
    for (const d of css.slice(bodyStart, close).matchAll(/(--[\w-]+)\s*:\s*([^;}]+)/g)) tokens[d[1]] = d[2].trim();
    if (!root) blockAt.set(m.index + m[0].length + (open[0].length - open[0].trimStart().length), id);
    themes.push({ id, title, summary, root, line, tokens });
  }
  for (const m of css.matchAll(THEME_BLOCK)) {
    const at = m.index + m[0].indexOf('[');
    const line = lineOf(at);
    if (blockAt.get(at) !== m[2])
      throw new Error(`os.css line ${line}: [data-theme="${m[2]}"] has no /* @theme ${m[2]}: <Title> — <summary> */ header on the line before it`);
  }
  const roots = themes.filter(t => t.root);
  if (roots.length !== 1) throw new Error(roots.length ? `os.css: ${roots.map(t => '@theme ' + t.id).join(' and ')} both sit on :root; one theme is the default` : 'os.css: no @theme header on :root, so there is no default theme');
  return themes;
}

const Theme = {
  KEY: 'vibeos-theme',
  id: 'win95',
  // What load() found: the stored id the loaded css does not define, or the
  // parse error — surfaced in the chat and in Settings > Design, never a
  // failed boot.
  lost: null,
  error: null,
  parse: parseThemes,

  // The stylesheet this page runs: the stored fork when the loader booted
  // one, else the served file — the loader's record, not document.styleSheets,
  // so a fork's new block is listed on the boot that runs it.
  async css() {
    if (typeof this._css === 'string') return this._css;
    const b = window.__vibeosBoot;
    if (!b || !b.files) throw new Error('__vibeosBoot.files is missing: the kernel must boot from the vibeOS loader');
    let text;
    if (b.files['os.css'] === 'stored') {
      text = b.stored && b.stored.files && b.stored.files['os.css'];
      if (typeof text !== 'string') throw new Error('the loader says system/os.css is stored but handed over no text');
    } else text = (await Workspace.fetchServed('os.css')).text;
    this._css = text;
    return text;
  },

  async list() {
    return parseThemes(await this.css());
  },

  // ?safe=1 (and a recovery boot) runs the stock look without touching what
  // is stored, so a bad theme is always one URL away from being escapable.
  // The attribute is set at once from storage so a light desktop does not
  // flash dark; the id is checked against the css as soon as it is read.
  load(opts) {
    let safeMode = (opts && opts.stock) || false;
    try { safeMode = safeMode || new URLSearchParams(location.search).has('safe'); } catch {}
    if (safeMode) { this.ready = Promise.resolve(); return this.ready; }
    let stored = null;
    try { stored = localStorage.getItem(this.KEY); } catch {}
    if (stored && stored[0] === '{') {
      // The record an older desktop wrote: { id, custom }. The id is real;
      // the overrides were tokens, and a theme is a css block now.
      try { stored = JSON.parse(stored).id; } catch { stored = null; }
    }
    if (typeof stored === 'string' && THEME_ID.test(stored)) this.apply(stored);
    this.ready = this.verify(stored);
    return this.ready;
  },

  async verify(stored) {
    let themes;
    try { themes = await this.list(); }
    catch (e) {
      this.error = e.message;
      console.error('themes:', e);
      Chat.line('Settings > Design cannot list the themes: ' + e.message + ' — fix system/os.css (or write it empty to go back to the served one).', true);
      return;
    }
    const dflt = themes.find(t => t.root).id;
    if (stored === null || stored === undefined) { this.apply(dflt, themes); return; }
    if (themes.some(t => t.id === stored)) { this.apply(stored, themes); this.store(stored, themes); return; }
    this.lost = stored;
    this.apply(dflt, themes);
    this.store(dflt, themes);
    Chat.line(`The theme "${String(stored).slice(0, 40)}" this browser had chosen is not in system/os.css any more (it defines ${themes.map(t => t.id).join(', ')}), so the desktop is on ${dflt}. Pick one in Settings > Design or ask for it back.`, true);
  },

  // The attribute: absent for the default (the :root palette), the id
  // otherwise. With the list in hand the default is known; before the css is
  // read (the flash-free path at boot) any id goes on and verify() settles it.
  apply(id, themes) {
    this.id = id;
    const root = document.documentElement;
    const theme = themes && themes.find(t => t.id === id);
    if (theme && theme.root) delete root.dataset.theme;
    else root.dataset.theme = id;
  },

  // What is stored is the id string, and nothing for the default: a stored
  // default id went on <html> as data-theme until verify() took it off, and
  // a later fork that renamed the :root header reported it "lost" to someone
  // who only ever picked the default. An older { id, custom } record is
  // rewritten here on the boot that reads it.
  store(id, themes) {
    const theme = themes.find(t => t.id === id);
    if (!theme) throw new Error('Theme.store: ' + id + ' is not in the list');
    try { if (theme.root) localStorage.removeItem(this.KEY); else localStorage.setItem(this.KEY, id); } catch {}
  },

  async set(id) {
    if (typeof id !== 'string' || !THEME_ID.test(id)) throw new Error('a theme is its id: ' + String(id).slice(0, 40));
    const themes = await this.list();
    if (!themes.some(t => t.id === id)) throw new Error(`unknown theme: ${id}. system/os.css defines ${themes.map(t => t.id).join(', ')}; a new one is a [data-theme="${id}"] block with its @theme header.`);
    this.apply(id, themes);
    this.lost = null;
    this.store(id, themes);
    return { theme: id };
  },

  async reset() {
    const themes = await this.list();
    const dflt = themes.find(t => t.root).id;
    this.apply(dflt, themes);
    this.lost = null;
    this.store(dflt, themes);
  },
};

function withSkills(prompt) {
  return VibeOSSkills.composePrompt(prompt);
}

function forImage(prompt) {
  const line = IMAGES[VM.bootedImage || VM.image].shellLine;
  return prompt.replace(IMAGES.busybox.shellLine, line);
}

// The tool surface and the operating manual — the app contract, the tool
// schemas and their descriptions, the MCP instructions, the one-shot prompt —
// are public/app/tools.js, served beside this file and never forked: the
// Codex route and vibeos-mcp read the same objects, so there is no second
// copy to drift. A fork of this file reads them from there on every boot.
if (typeof VibeOSTools === 'undefined') throw new Error('tools.js did not load: the vibeOS loader serves it beside the kernel, and kernel/agent.js cannot describe its tools without it');
const { PASTE_KEY_SYSTEM_PROMPT, TOOL_SCHEMAS, MCP_TOOL_SCHEMAS, MCP_INSTRUCTIONS } = VibeOSTools;


const PROXY = '/api/proxy?url=';

/* localhost is the machine's, not the laptop's. A dev server started in the
   Terminal listens inside v86, where the proxy cannot reach and the host
   browser must not try: http://localhost is "potentially trustworthy", so a
   page rendered with <base href="http://localhost:3000/"> makes the HOST
   browser fetch /logo.png from whatever the developer runs on their own port
   3000. So a guest URL is fetched from inside the guest — the status line over
   serial, the body over 9p as a root-level dotfile on /mnt (listFiles hides
   dotfiles, so Sync and the Files app never see it) — and the page is rendered
   with every subresource that points back at the guest blanked to data:,.
   ---------------------------------------------------------------------- */
// *.localhost too: browsers resolve any such name to loopback without DNS.
const GUEST_HOST = /^((?:[^.]+\.)*localhost|127(?:\.\d{1,3}){3}|0\.0\.0\.0|\[::1\]|::1)$/i;
const isGuestHost = (url) => {
  let host;
  try { host = new URL(url).hostname; } catch { return false; }
  return GUEST_HOST.test(host) || (!!VM.ip && host === VM.ip);
};
const escHtml = (s) => String(s).replace(/[<>&"]/g, c => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;' }[c]));

let guestFetchSeq = 0;
// -> { ok, status, type, text, finalUrl, via }. Throws with a sentence when the
// machine is down, nothing listens, the fetch times out, or the guest has
// neither curl nor wget. curl where it exists (status, type and final URL come
// from -w); busybox wget otherwise (-S prints the response headers to stderr;
// it keeps no body for a non-2xx status and exits 1 with a sentence instead —
// measured on linux4.iso, BusyBox 1.28.4: "server returned error: HTTP/1.0 404
// Not Found", "can't connect to remote host (127.0.0.1): Connection refused").
async function guestFetch(url) {
  if (!VM.ready()) throw new Error('localhost is inside the machine, and the machine is not running yet');
  if (/['\r\n]/.test(url)) throw new Error("a single quote or a line break in the URL cannot be passed to the machine's shell: " + url);
  const n = ++guestFetchSeq;
  const name = `.vfetch-${n}`;
  // A script on /mnt, not a long command line: the serial line editor wraps
  // what it echoes at 80 columns, and exec's filter only drops an echo that
  // matches the command whole, so a long command line comes back inside its
  // own output.
  const script = `u='${url}'; o=/mnt/${name}; e=/tmp/${name}.err
if command -v curl >/dev/null 2>&1; then
  curl -sS -L --max-time 15 -o "$o" -w '\\n__vfetch-w status=%{http_code} type=%{content_type} url=%{url_effective}\\n' "$u" 2>"$e"; rc=$?; via=curl
elif command -v wget >/dev/null 2>&1; then
  wget -S -T 15 -O "$o" "$u" 2>"$e"; rc=$?; via=wget
else rc=127; via=none; fi
sync
echo "__vfetch rc=$rc via=$via"
cat "$e" 2>/dev/null
`;
  await VM.writeQuietly(name + '.sh', new TextEncoder().encode(script));
  const host = new URL(url).host;
  try {
    const out = await VM.exec(`sh /mnt/${name}.sh`, 25000);
    const m = out.match(/^__vfetch rc=(\d+) via=(\w+)$/m);
    if (!m) throw new Error('the machine gave no answer for ' + url + ': ' + out.slice(-200));
    const rc = +m[1], via = m[2];
    const head = out.slice(0, m.index), tail = out.slice(m.index + m[0].length).trim();
    if (via === 'none') throw new Error("the Browser's localhost needs curl or wget in the machine, and this one has neither");
    const refused = () => { throw new Error(`nothing is listening on ${host} inside the machine (localhost here is the VM's, not your laptop's)`); };
    const timedOut = () => { throw new Error(`${host} did not answer within 15 s inside the machine (${tail.split('\n').filter(l => /^(wget|curl):/.test(l)).join('; ') || via})`); };
    let status = 0, type = '', finalUrl = url;
    if (via === 'curl') {
      if (rc === 7) refused();
      if (rc === 28) timedOut();
      if (rc !== 0) throw new Error(`curl inside the machine failed (exit ${rc}): ${tail || 'no detail'}`);
      const w = head.match(/^__vfetch-w status=(\d+) type=(.*?) url=(.*)$/m);
      if (!w) throw new Error('curl inside the machine returned no status line: ' + head.slice(-200));
      status = +w[1]; type = w[2]; finalUrl = w[3] || url;
    } else {
      if (/Connection refused/.test(tail)) refused();
      if (/timed out|Resource temporarily unavailable/.test(tail)) timedOut();
      // Last status wins: -S prints every hop of a redirect. Same for the rest.
      const all = [...tail.matchAll(/^\s*HTTP\/\d\.\d (\d{3})/gm)];
      const err = tail.match(/server returned error: HTTP\/\d\.\d (\d{3})/);
      if (!all.length && !err) {
        throw new Error(`wget inside the machine failed (exit ${rc}): ${tail.split('\n').filter(l => /^wget:/.test(l)).join('; ') || tail.slice(-200) || 'no detail'}`);
      }
      status = +(err ? err[1] : all[all.length - 1][1]);
      const ct = [...tail.matchAll(/^\s*Content-Type:\s*(.*)$/gim)];
      type = ct.length ? ct[ct.length - 1][1].trim() : '';
      const loc = [...tail.matchAll(/^\s*Location:\s*(\S+)/gim)];
      if (loc.length) { try { finalUrl = new URL(loc[loc.length - 1][1], url).href; } catch {} }
      if (rc !== 0) {
        // wget saved nothing: say what the server said, and that the body is gone.
        return { ok: false, status, type, finalUrl, via, text: `${host} answered ${status} (busybox wget keeps no body for an error status; curl would)` };
      }
    }
    const bytes = await VM.readFile(name);
    if (!bytes) throw new Error(`the machine wrote no body for ${url} (${via} exit ${rc})`);
    return { ok: status >= 200 && status < 300, status, type, finalUrl, via, text: new TextDecoder().decode(bytes) };
  } finally {
    VM.exec(`rm -f /mnt/${name} /mnt/${name}.sh /tmp/${name}.err`).catch(() => {});
  }
}


/* ---------- the agent's eyes on the web -------------------------------

   Both tools go through /api/proxy, so they inherit its SSRF blocks and its
   limits: no scripts ever run, which means a site that renders entirely in
   JavaScript returns nothing useful, and some sites refuse our egress outright.

   Search is Marginalia. Measured through this proxy on 2026-09-02: DuckDuckGo
   (all three endpoints) and Ecosia hard-403; Google and Bing answer 200 but
   emit no plain result links, so nothing is parseable without running their
   JS; Brave answered well once and then served a bot-check page for every
   query after. Marginalia throttles with a "Wait For A Moment" page that
   succeeds on retry, and it welcomes crawlers rather than fighting them —
   a soft, retryable limit beats a hard block for something that runs
   unattended from one datacenter address.
   -------------------------------------------------------------------- */

const WebTools = {
  MAX_TEXT: 12000,

  hostOf(url) { try { return new URL(url).host; } catch { return url; } },

  async viaProxy(url) {
    const r = await fetch(PROXY + encodeURIComponent(url), {
      headers: { 'ngrok-skip-browser-warning': '1' },
    });
    const text = await r.text();
    return { ok: r.ok, status: r.status, text, finalUrl: r.headers.get('x-final-url') || url,
             type: r.headers.get('content-type') || '' };
  },

  toText(html) {
    const doc = new DOMParser().parseFromString(html, 'text/html');
    doc.querySelectorAll('script,style,noscript,svg,template').forEach(n => n.remove());
    // textContent alone welds block elements together — "Example DomainThis
    // domain is for..." — which reads as one run-on sentence to the model.
    // Give every block a line break of its own first.
    doc.querySelectorAll('p,div,br,li,tr,h1,h2,h3,h4,h5,h6,section,article,header,footer,nav,td,pre,blockquote')
      .forEach(n => n.after(doc.createTextNode('\n')));
    return (doc.body ? doc.body.textContent : '').replace(/[ \t]+/g, ' ')
      .replace(/\n\s*\n\s*\n+/g, '\n\n').trim();
  },

  async fetchPage(url) {
    if (!/^https?:\/\//i.test(url)) return { ok: false, error: 'web_fetch needs an absolute http(s) URL.' };
    const r = await this.viaProxy(url);
    if (!r.ok) {
      // Say who refused and why. The agent must report this, not paper over it
      // with a plausible-sounding summary of a page it never read.
      const why = (r.status === 403 || r.status === 429)
        ? `${this.hostOf(url)} refuses requests from datacenter addresses, which is what this proxy is. The page could not be read.`
        : (r.text || '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200);
      return { ok: false, status: r.status, error: `${this.hostOf(url)} returned ${r.status}. ${why}` };
    }
    const isHtml = r.type.includes('text/html');
    const body = isHtml ? this.toText(r.text) : r.text;
    let title = '';
    if (isHtml) {
      const m = r.text.match(/<title[^>]*>([\s\S]{0,200}?)<\/title>/i);
      if (m) title = m[1].replace(/\s+/g, ' ').trim();
    }
    return {
      ok: true, url: r.finalUrl, title,
      text: body.slice(0, this.MAX_TEXT),
      truncated: body.length > this.MAX_TEXT,
      note: isHtml && body.length < 200
        ? 'This page returned almost no text, which usually means it renders itself with JavaScript. Scripts never run here, so its content is not available.'
        : undefined,
    };
  },

  parseResults(html, engineDomain) {
    const doc = new DOMParser().parseFromString(html, 'text/html');
    const seen = new Set(), out = [];
    for (const a of doc.querySelectorAll('a[href^="http"]')) {
      let u;
      try { u = new URL(a.href); } catch { continue; }
      if (u.host === engineDomain || u.host.endsWith('.' + engineDomain)) continue;
      const title = (a.textContent || '').replace(/\s+/g, ' ').trim();
      // Results appear twice: once as a bare-URL anchor, once with the real
      // title. Skip the bare one so the title we keep is the readable one.
      if (title.length < 8 || /^https?:\/\//i.test(title)) continue;
      const key = u.host + u.pathname;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ title: title.slice(0, 140), url: a.href });
      if (out.length >= 8) break;
    }
    return out;
  },

  async search(query) {
    const q = (query || '').trim();
    if (!q) return { ok: false, error: 'web_search needs a query.' };
    const host = 'old-search.marginalia.nu';
    const url = `https://${host}/search?query=` + encodeURIComponent(q);

    // The throttle clears in seconds, so back off and try again rather than
    // handing the model an empty result it might be tempted to fill in.
    for (let attempt = 0; attempt < 3; attempt++) {
      const r = await this.viaProxy(url);
      if (!r.ok) return { ok: false, error: `search is unavailable — the engine returned ${r.status}.` };
      if (/Wait For A Moment/i.test(r.text)) {
        // Soft throttle, not a refusal. One retry, then admit it.
        if (attempt < 2) { await new Promise(res => setTimeout(res, 1500 * (attempt + 1))); continue; }
        return { ok: false, error: 'search is rate-limited right now. Say so rather than guessing at results.' };
      }
      const results = this.parseResults(r.text, 'marginalia.nu');
      if (!results.length) return { ok: false, error: 'the search returned no readable results.' };
      return { ok: true, engine: 'marginalia', query: q, results };
    }
    return { ok: false, error: 'search is rate-limited right now.' };
  },
};

/* ---------- letting the guest drive the desktop -----------------------

   The agent runs in the page, not in the VM, and that is the right way round:
   all but one of its tools are host-only — create_app ends in import(blobURL),
   edit_file writes the workspace and reload_ui repaints the host document, the
   web tools go out through the page's proxy. Moving the loop into the guest
   would turn every call but vm_exec into a round-trip back out, to gain speed
   on the one that is already cheapest.

   So the loop stays, and the guest gets a door instead. A process inside Linux
   writes a request file; the write hook the desktop already installs fires;
   the host runs the tool and writes the answer back. Same executeTool the
   agent uses, so bash gets exactly the agent's abilities and no others.

   This is deliberately open: anything running in the VM can use it. That was
   an explicit call — the VM is trusted here — and it is worth being clear that
   it means anything reaching the VM (curl'd, apt-installed, unpacked from an
   archive) can create an app or restyle the desktop without a click.
   -------------------------------------------------------------------- */

// Exactly the agent's tools (tools.js), plus the js verb bridgeCall handles itself.
const GUEST_TOOLS = new Set(VibeOSTools.TOOL_NAMES);

/* ---------- MCP mailbox (data/mcp-mailbox-in.jsonl) ----------------------

   While vibeos-mcp drives the desktop, the person still types in vibeOS chat.
   Those lines land here; get_mailbox returns them to the agent and
   reply_mailbox paints an assistant bubble. Every other MCP tool result
   carries a mailbox hint when unread > 0 (lib/mailbox.ts pins the shape).
   -------------------------------------------------------------------- */
const MAILBOX_IN_PATH = 'data/mcp-mailbox-in.jsonl';
const MAILBOX_STATE_PATH = 'data/mcp-mailbox-state.json';

function attachMailboxHint(result, unread) {
  if (!result || typeof result !== 'object' || unread <= 0) return result;
  const hint = unread + ' unread — call get_mailbox';
  return { ...result, mailbox: { unread, hint }, mailbox_hint: 'mailbox: ' + hint };
}

const Mailbox = {
  messages: [],
  readThrough: 0,
  loaded: false,
  loadPromise: null,

  unreadCount() {
    return this.messages.filter(m => m.id > this.readThrough).length;
  },

  async load() {
    if (this.loaded) return;
    if (!this.loadPromise) this.loadPromise = this._load();
    await this.loadPromise;
  },

  async _load() {
    this.messages = [];
    this.readThrough = 0;
    if (Workspace.open) {
      try {
        const st = await Workspace.readPath(MAILBOX_STATE_PATH);
        const o = JSON.parse(st);
        if (typeof o.readThrough === 'number' && o.readThrough >= 0) this.readThrough = o.readThrough;
      } catch {}
      try {
        const raw = await Workspace.readPath(MAILBOX_IN_PATH);
        for (const line of raw.split('\n')) {
          const t = line.trim();
          if (!t) continue;
          try { this.messages.push(JSON.parse(t)); } catch {}
        }
      } catch {}
    }
    this.loaded = true;
  },

  async persistState() {
    if (!Workspace.open) return;
    await Workspace.writePath(MAILBOX_STATE_PATH, JSON.stringify({ readThrough: this.readThrough }) + '\n');
  },

  async appendLine(obj) {
    const line = JSON.stringify(obj) + '\n';
    if (Workspace.open) {
      let prev = '';
      try { prev = await Workspace.readPath(MAILBOX_IN_PATH); } catch {}
      await Workspace.writePath(MAILBOX_IN_PATH, prev + line);
    }
    this.messages.push(obj);
  },

  async appendFromHuman(text, images) {
    await this.load();
    const id = this.messages.length ? Math.max(...this.messages.map(m => m.id)) + 1 : 1;
    const entry = { id, at: Date.now(), role: 'human', text: String(text || '').trim() };
    if (images && images.length) {
      entry.images = images.map(im => {
        const m = /^data:(image\/[a-z+]+);base64,(.+)$/i.exec(im.dataUrl || '');
        return m ? { mime: m[1], base64: m[2].slice(0, 120000) } : null;
      }).filter(Boolean);
    }
    await this.appendLine(entry);
    track('mailbox_human', { images: entry.images ? entry.images.length : 0 });
    return entry;
  },

  async get(input) {
    await this.load();
    const after = input && input.after;
    const limit = Math.min(Math.max((input && input.limit) || 50, 1), 100);
    const consume = !(input && input.consume === false);
    let list = this.messages;
    if (after !== undefined && after !== null && after !== '') {
      const n = Number(after);
      if (!Number.isFinite(n) || n < 0) return { ok: false, error: 'after must be a non-negative message id' };
      list = list.filter(m => m.id > n);
    } else {
      list = list.filter(m => m.id > this.readThrough);
    }
    const slice = list.slice(0, limit);
    const cursor = slice.length ? slice[slice.length - 1].id : (typeof after === 'number' ? after : this.readThrough);
    if (consume && slice.length) {
      this.readThrough = Math.max(this.readThrough, cursor);
      await this.persistState();
    }
    return {
      ok: true,
      path: MAILBOX_IN_PATH,
      messages: slice,
      cursor,
      unread: this.unreadCount(),
      note: 'Store cursor from the last message id; pass after to read without clearing unread (consume: false).',
    };
  },

  async reply(text) {
    const body = String(text || '').trim();
    if (!body) return { ok: false, error: 'text is required' };
    await Chat.load();
    const reply = { role: 'assistant', text: body, mailbox: true };
    Chat.turns.push(reply);
    await Chat.persist();
    Chat.emit('done', { reply, mailbox: true });
    track('mailbox_agent_reply');
    return { ok: true, delivered: true, length: body.length };
  },
};

// What the agent is told about the shell's own apps. They are functions in
// os.js, so "change the Browser" is an edit to system/os.js — not a request.
// One sentence, said wherever the agent or the person looks at /mnt, so a
// directory made in the guest is not discovered missing from the folder later.
const MOUNT_MAPPING = '/mnt is the workspace, flat: /mnt/<name> is data/<name> and /mnt/<name>.js is apps/<name>.js; system/ is not in /mnt except as /mnt/system, a read-only copy of the OS source the loader ran (kernel/, ui/, os.css, index.html — never chat.json or snapshots) for cat, grep and diff and subdirectories under /mnt are not mirrored, nor are symlinks or special files — only regular files at the root of /mnt (the rest is listed under unmirrored).';
const BUILTIN_APPS = () => Object.entries(UI.stable().SHELL).map(([id, s]) => ({
  id, title: s.title, builtin: true,
  source: 'system/' + s.file, hint: `search_file system/${s.file} for "function ${s.render}"; reload_ui applies the edit live`,
}));

// One gate for every door into the desktop that is not the built-in agent:
// the guest CLI (a file in /mnt) and a remote agent (a frame over the relay)
// get exactly the agent's tools plus the js verb, and nothing else. `event`
// is the analytics name: guest_rpc or mcp_call. Never throws — a caller
// writes or sends whatever comes back.
async function bridgeCall(call, event) {
  if (!call || typeof call !== 'object' || !call.tool) return { ok: false, error: 'request needs a "tool" field' };
  if (event === 'mcp_call' && Hosted.byoLocked) return { ok: false, error: Hosted.refuseByo().message };
  if (call.tool === 'js') {
    // `vibeos js '<code>'` runs in the desktop's own origin and returns the
    // value (awaited) as JSON. The machine is trusted and the agent can
    // already rewrite the kernel through write_file, so this is not a new
    // power, only a shorter path to it: a script in the VM can open a window,
    // read VM.state, or call any desktop function without editing a file first.
    track(event, { tool: 'js' });
    try {
      const code = call.input && call.input.code;
      if (typeof code !== 'string' || !code.trim()) throw new Error('js needs {"code": "<javascript>"}');
      let value;
      try { value = await (0, eval)(`(async () => (${code}))()`); }
      catch { value = await (0, eval)(`(async () => { ${code} })()`); }
      return { ok: true, value: value === undefined ? null : JSON.parse(JSON.stringify(value)) };
    } catch (e) { return { ok: false, error: e.message }; }
  }
  if (!GUEST_TOOLS.has(call.tool)) return { ok: false, error: 'unknown tool: ' + call.tool, available: [...GUEST_TOOLS, 'js'] };
  track(event, { tool: call.tool });
  let result;
  // remember: false, spelled out — a read made by the guest CLI or a remote
  // agent is not the chat model's own, and must never reach its read memory.
  try { result = await Agent.executeTool({ toolName: call.tool, input: call.input || {} }, null, false, event === 'mcp_call' ? 'mcp' : 'guest'); }
  catch (e) { result = { ok: false, error: e.message }; }
  if (event === 'guest_rpc') guestSystemNote(call, result);
  if (event === 'mcp_call') {
    const unread = Mailbox.unreadCount();
    if (unread > 0) result = attachMailboxHint(result && typeof result === 'object' ? result : { ok: false, error: String(result) }, unread);
  }
  return result;
}

// A process in the machine keeps root on the OS (aleks: root, no confirm),
// so a write under system/ or a reload that came from the guest — an apk
// post-install as easily as the person's own script — is said in the chat,
// naming the tool and the file, whether it was applied or refused.
const GUEST_SYSTEM_TOOLS = new Set(['edit_file', 'write_file', 'reload_ui', 'reload_os']);
function guestSystemNote(call, result) {
  if (!GUEST_SYSTEM_TOOLS.has(call.tool)) return;
  const path = call.input && typeof call.input.path === 'string' ? call.input.path : '';
  if (/^(edit|write)_file$/.test(call.tool) && !/^\/?system\//.test(path)) return;
  const what = call.tool + (path ? ' ' + path : '');
  const outcome = result && result.ok ? 'applied' : 'refused: ' + String(result && result.error || 'no reply').slice(0, 200);
  track('guest_system_write', { tool: call.tool, ok: !!(result && result.ok) });
  Chat.line('From inside the machine (the vibeos command): ' + what + ' — ' + outcome, !(result && result.ok));
}

const GuestBridge = {
  PREFIX: 'rpc-req-',
  CLI: 'vibeos',
  running: false,
  _done: new Set(),

  // One file per request, never reused. Rewriting a single shared file looked
  // simpler and was wrong: a shorter write leaves the earlier, longer content's
  // tail in place, so the host read valid JSON followed by the garbage of the
  // last call. A fresh name per call sidesteps truncation entirely and lets
  // two calls be in flight without colliding.
  cli() {
    return [
      '#!/bin/sh',
      '# vibeOS guest CLI — call the desktop from inside the VM.',
      '# usage: vibeos <tool> [json]   e.g. vibeos read_desktop \'{}\'',
      'if [ -z "$1" ]; then echo "usage: vibeos <tool> [json]" >&2; exit 2; fi',
      'ID=$$$(date +%s 2>/dev/null || echo 0)',
      'REQ=/mnt/' + this.PREFIX + '$ID.json',
      'RES=/mnt/rpc-res-$ID.json',
      // NOT ${2:-{}} — the shell closes the expansion at the first brace and
      // leaves a literal } behind, so every request arrived with one extra
      // closing brace and failed to parse.
      'INPUT="$2"',
      'if [ -z "$INPUT" ]; then INPUT="{}"; fi',
      'printf \'{"id":"%s","tool":"%s","input":%s}\' "$ID" "$1" "$INPUT" > "$REQ"',
      'i=0',
      'while [ $i -lt 600 ]; do',
      '  if [ -f "$RES" ]; then cat "$RES"; echo; rm -f "$REQ" "$RES"; exit 0; fi',
      '  i=$((i+1))',
      '  sleep 0.1 2>/dev/null || sleep 1',
      'done',
      'rm -f "$REQ"',
      'echo "vibeos: no answer from the desktop" >&2; exit 1',
      '',
    ].join('\n');
  },

  async install() {
    if (!VM.ready()) return false;
    await VM.writeQuietly(this.CLI, new TextEncoder().encode(this.cli()));
    // /mnt is a 9p mount and not on PATH, so put a runnable copy where the
    // shell looks. Verify rather than assume: this runs on two different images.
    const out = await VM.exec(
      'for d in /usr/bin /bin /usr/local/bin; do [ -d "$d" ] && cp /mnt/' + this.CLI + ' "$d/' + this.CLI +
      '" 2>/dev/null && chmod +x "$d/' + this.CLI + '" 2>/dev/null && break; done; command -v ' + this.CLI + ' 2>/dev/null');
    return /bin\/vibeos/.test(out);
  },

  start() {
    if (this.running) return;
    this.running = true;
    // Undebounced: the request file is the whole point, and the 800ms sync
    // debounce would be added to every call.
    VM.onWrite(() => this.poll());
  },

  // A guest write arrives as more than one event — the file is created, then
  // the data lands — so a poll that ran on the first event alone would read an
  // empty file. A write during a poll marks the work dirty and the loop goes
  // round again rather than being dropped.
  async poll() {
    if (!VM.ready()) return;
    if (this._busy) { this._pending = true; return; }
    this._busy = true;
    try {
      do {
        this._pending = false;
        await this.sweep();
      } while (this._pending);
    } finally { this._busy = false; }
  },

  async sweep() {
    const files = VM.listFiles() || [];
    for (const f of files) {
      if (!f.name || !f.name.startsWith(this.PREFIX) || this._done.has(f.name)) continue;
      let raw;
      try { raw = await VM.readText(f.name); } catch { continue; }
      if (!raw || !/}\s*$/.test(raw)) continue;   // still being written
      this._done.add(f.name);
      const id = f.name.slice(this.PREFIX.length).replace(/\.json$/, '');

      let call;
      try { call = JSON.parse(raw); }
      catch (e) { await this.answer(id, { ok: false, error: 'request was not valid JSON: ' + e.message }); continue; }
      await this.answer(id, await bridgeCall(call, 'guest_rpc'));
    }
    // The guest deletes its own files; forget names that are gone so the set
    // cannot grow without bound in a long session.
    if (this._done.size > 200) {
      const live = new Set((VM.listFiles() || []).map(f => f.name));
      for (const n of this._done) if (!live.has(n)) this._done.delete(n);
    }
  },

  async answer(id, result) {
    const body = JSON.stringify({ id, ...result });
    // writeQuietly so the reply does not re-trigger the hook that called us.
    try { await VM.writeQuietly('rpc-res-' + id + '.json', new TextEncoder().encode(body)); } catch {}
  },
};

// Tool schemas for the paste-key path. lib/agent-tools.ts is the server's copy
// and tests/agent-tools.test.ts pins the two name lists equal, so a tool added
// on one side cannot quietly go missing on the other.
/* ---------- what the desktop looks like, as text --------------------

   An agent on vibeos-mcp has no eyes: it built a window and could not tell
   whether the window said anything. read_desktop is the substitute for a
   screenshot of the page (nothing that rasterises the DOM is vendored):
   the window records, the dock, the machine pill, and on request one
   window's body as text per block or as markup with nothing executable
   left in it, or the machine's VGA screen, which v86 can draw. Every
   string is a value in a JSON reply; nothing here runs anything.
   -------------------------------------------------------------------- */
const Desktop = {
  TEXT_MAX: 8 * 1024, DOM_MAX: 16 * 1024,
  // The relay carries 128 KB a frame and the reply is JSON around the
  // image, so the picture itself stays under 110 KB of base64.
  IMAGE_WIDE: 1024, IMAGE_SIDES: [1024, 768, 512], IMAGE_QUALITIES: [0.85, 0.7, 0.55, 0.4, 0.3, 0.2], IMAGE_B64_MAX: 110 * 1024,
  BLOCK: /^(DIV|P|LI|TR|H[1-6]|PRE|SECTION|ARTICLE|HEADER|FOOTER|UL|OL|TABLE|TEXTAREA|BUTTON|LABEL|FORM|DETAILS|SUMMARY|BLOCKQUOTE|DT|DD|OPTION|NAV|ASIDE|MAIN|HR|BR)$/,
  DROP: /^(SCRIPT|STYLE|TEMPLATE|NOSCRIPT|IFRAME|FRAME|FRAMESET|OBJECT|EMBED|APPLET|LINK|BASE|META)$/,
  // Anything that loads bytes or names a document: its url is dropped in dom().
  URL_ATTR: /^(src|srcset|href|xlink:href|poster|action|formaction|data|background|ping|cite|longdesc|codebase|manifest|usemap)$/,
  MEDIA: /^(IMG|VIDEO|AUDIO|SOURCE|TRACK|PICTURE|INPUT|IMAGE|USE|FEIMAGE)$/,
  SECRET_INPUT: /^(password|hidden)$/i,

  px(v) { const n = parseFloat(v); return Number.isFinite(n) ? Math.round(n) : null; },

  windows() {
    const shell = UI.stable().SHELL;
    return Windows.list.map(rec => {
      const el = rec.el, s = rec.spec;
      const app = s.opts && s.opts.app;
      const builtin = s.id && shell[s.id] ? shell[s.id] : null;
      const out = {
        id: rec.id, app: this.appId(rec), title: String(s.title), badge: String(s.badge || ''),
        builtin: !!builtin, kind: builtin ? 'builtin' : app ? 'app' : 'other',
        minimized: !!el && el.classList.contains('min'), zoomed: !!el && el.dataset.full === '1',
        z: el ? Number(el.style.zIndex) || 0 : 0,
        x: el ? this.px(el.style.left) : null, y: el ? this.px(el.style.top) : null,
        w: el ? this.px(el.style.width) : null, h: el ? this.px(el.style.height) : null,
      };
      if (builtin) out.file = 'system/' + builtin.file;
      else if (app && app.name) out.file = 'apps/' + app.name;
      if (app) out.requires = Array.isArray(app.requires) ? app.requires.slice() : [];
      if (s.opts && typeof s.opts.tab === 'string') out.tab = s.opts.tab;
      return out;
    }).sort((a, b) => b.z - a.z);
  },

  // What paintDock paints, from the list it paints from: the shell's two
  // icons, the first eight apps, Settings.
  async dock() {
    const shell = UI.stable().SHELL;
    const { apps } = await Apps.list();
    const entry = (id, title, icon) => ({ id, title: String(title), builtin: true, file: 'system/' + shell[id].file, icon });
    const { BUILTIN_ICONS } = UI.stable();
    return [
      entry('chat', shell.chat.title, BUILTIN_ICONS.chat),
      entry('browser', shell.browser.title, BUILTIN_ICONS.browser),
      ...apps.slice(0, 8).map(a => ({ id: 'apps/' + a.name, title: String(a.title), builtin: false, file: 'apps/' + a.name, requires: a.requires, icon: a.icon })),
      entry('settings', shell.settings.title, BUILTIN_ICONS.settings),
    ];
  },

  vm() {
    const pill = document.getElementById('lxText');
    return { state: VM.state, image: VM.bootedImage || null, net: VM.net || null, tty: VM.ttyState || null, ip: VM.ip || null, restored: !!VM.restored, pill: pill ? pill.textContent : '' };
  },

  // The page's error log (the loader's, so a throw before the kernel ran is
  // there too), newest first: what the red bar showed (shown: true) and what
  // was kept off it (an extension's throw, a sync failure). Redacted like a
  // first prompt — a provider error can quote a key back.
  ERRORS_SHOWN: 10,
  errors() {
    if (!window.__vibeosErrors) throw new Error('window.__vibeosErrors is missing: the kernel must boot from the vibeOS loader');
    return window.__vibeosErrors.list().slice(0, this.ERRORS_SHOWN).map(e => ({ ...e, message: redactPrompt(e.message), source: redactPrompt(e.source) }));
  },

  async overview() {
    const windows = this.windows();
    return { ok: true, windows, dock: await this.dock(), vm: this.vm(), theme: Theme.id, workspace: Workspace.label, errors: this.errors(),
             remote: { state: RemoteBridge.state, agent: RemoteBridge.agentName || null, sampling: RemoteBridge.sampling },
             note: windows.length ? 'windows are top first; pass { window: <title or app id> } for one window\'s text' : 'no window is open' };
  },

  // A window's app id is its shell id (chat, browser, settings) or its
  // app file (apps/<name>.js) — what the windows list and the dock print.
  appId(rec) {
    const app = rec.spec.opts && rec.spec.opts.app;
    return rec.spec.id || (app && app.name ? 'apps/' + app.name : null);
  },

  find(which) {
    const want = String(which), lower = want.toLowerCase();
    const recs = Windows.list;
    const byId = recs.find(r => r.id === want) || recs.find(r => this.appId(r) === want) || recs.find(r => (this.appId(r) || '').toLowerCase() === lower)
      || recs.find(r => String(r.spec.title) === want) || recs.find(r => String(r.spec.title).toLowerCase() === lower);
    if (!byId) throw new Error('no open window is "' + want + '"; open: ' + (recs.map(r => '"' + r.spec.title + '"' + (this.appId(r) ? ' (' + this.appId(r) + ')' : '')).join(', ') || 'none'));
    if (!byId.el) throw new Error('the window "' + byId.spec.title + '" has no chrome yet');
    return byId;
  },

  // One line per block, whitespace collapsed, form values in brackets so a
  // typed-but-unsent line is visible. Hidden nodes and script/style are not
  // text anyone sees, so they are not text here either — nor is a password
  // or a hidden field's value, which the reply would hand a remote agent.
  text(root) {
    const out = [];
    const walk = node => {
      for (const n of node.childNodes) {
        if (n.nodeType === 3) { out.push(n.nodeValue); continue; }
        if (n.nodeType !== 1) continue;
        if (this.DROP.test(n.tagName) || n.hidden) continue;
        const block = this.BLOCK.test(n.tagName);
        if (block) out.push('\n');
        if (n.tagName === 'INPUT' && this.SECRET_INPUT.test(n.type)) continue;
        if (n.tagName === 'INPUT' || n.tagName === 'TEXTAREA' || n.tagName === 'SELECT') out.push(n.value ? '[' + n.value + ']' : '');
        else walk(n);
        if (block) out.push('\n');
      }
    };
    walk(root);
    const lines = out.join('').split('\n').map(l => l.replace(/\s+/g, ' ').trim()).filter(Boolean);
    const text = lines.join('\n');
    return { text: text.slice(0, this.TEXT_MAX), truncated: text.length > this.TEXT_MAX, lines: lines.length };
  },

  // The markup with nothing that could run or fetch left in it: no script,
  // style, link or handler attributes; a url whose scheme is a script
  // (javascript:, vbscript: — the scheme read the way a browser reads it,
  // whitespace and control characters dropped, so java\nscript: is caught)
  // is removed from any attribute; every url on a media element, a form
  // or an svg image is replaced by data:, (a chat card's src is a whole
  // screenshot in base64, and a guest url would be fetched by the host).
  dom(root) {
    const copy = root.cloneNode(true);
    for (const n of [...copy.querySelectorAll('*')]) {
      if (this.DROP.test(n.tagName)) { n.remove(); continue; }
      const tag = n.tagName.toUpperCase();
      const secret = tag === 'INPUT' && this.SECRET_INPUT.test(n.type);
      for (const a of [...n.attributes]) {
        const name = a.name.toLowerCase();
        const scheme = a.value.replace(/[\s\x00-\x1f\x7f]/g, '').toLowerCase();
        if (name.startsWith('on') || name === 'srcdoc' || name === 'style' || /^(javascript|vbscript|livescript):|^data:text\/html/.test(scheme)) { n.removeAttribute(a.name); continue; }
        if (secret && name === 'value') { n.removeAttribute(a.name); continue; }
        if (this.URL_ATTR.test(name) && (this.MEDIA.test(tag) || tag === 'FORM' || tag === 'BUTTON' || name !== 'href')) n.setAttribute(a.name, 'data:,');
      }
    }
    const html = copy.outerHTML;
    return { dom: html.slice(0, this.DOM_MAX), truncated: html.length > this.DOM_MAX };
  },

  // The VGA screen: v86 draws text mode to a div of rows and graphics to a
  // canvas, and its screen adapter renders either as a PNG. The rows travel
  // as text too, so a text-mode console needs no image at all. The PNG is
  // re-encoded as a JPEG no wider than 1024 and under the relay's frame.
  async screen() {
    if (!VM.emu || !VM.screen) throw new Error('the machine is ' + VM.state + ': no screen');
    const adapter = VM.emu.screen_adapter;
    if (!adapter || typeof adapter.make_screenshot !== 'function' || typeof adapter.get_text_screen !== 'function') throw new Error('this v86 build has no screen adapter to draw from');
    const canvas = VM.screen.querySelector('canvas');
    const graphical = !!canvas && canvas.style.display !== 'none' && canvas.width > 0;
    const rows = adapter.get_text_screen().map(r => r.replace(/\s+$/, ''));
    const text = rows.join('\n').replace(/\n+$/, '');
    const png = adapter.make_screenshot().src;
    if (typeof png !== 'string' || !png.startsWith('data:image/png')) throw new Error('the screen adapter drew no PNG');
    const image = await this.jpeg(png);
    return { mode: graphical ? 'graphical' : 'text', image, text, size: graphical ? { width: canvas.width, height: canvas.height } : { cols: rows[0] ? rows[0].length : 0, rows: rows.length },
             note: graphical ? 'the machine is in graphics mode; the image is the frame' : 'text mode: the rows are the screen, the image is the same rows drawn' };
  },

  // A jpeg under `max` characters of base64: the longest side at IMAGE_WIDE
  // first, the quality stepping down, then the side stepping down
  // (IMAGE_SIDES) and the qualities again — a ui screenshot with text on
  // a flat colour missed a 43 KB share at every quality at 1024 (measured:
  // 84 KB at 0.85, 40 KB only under a 43 KB cap, refused under 30 KB), so
  // an ask with three or more pictures refused with no picture scaled.
  // The screen and an ask's pictures (RemoteBridge.ask) both go through
  // here; a refusal names the smallest it got to.
  async jpeg(src, max = this.IMAGE_B64_MAX) {
    const img = new Image();
    img.src = src;
    try { await img.decode(); } catch (e) { throw new Error('the image could not be decoded as a picture (' + (e && e.message ? e.message : String(e)) + ')'); }
    const longest = Math.max(img.naturalWidth, img.naturalHeight) || 1;
    const c = document.createElement('canvas');
    const ctx = c.getContext('2d');
    let smallest = Infinity, last = null;
    for (const side of [...new Set(this.IMAGE_SIDES.map(w => Math.min(w, longest)))]) {
      const scale = side / longest;
      c.width = Math.max(1, Math.round(img.naturalWidth * scale));
      c.height = Math.max(1, Math.round(img.naturalHeight * scale));
      ctx.fillStyle = '#000'; ctx.fillRect(0, 0, c.width, c.height);
      ctx.drawImage(img, 0, 0, c.width, c.height);
      for (const quality of this.IMAGE_QUALITIES) {
        const url = c.toDataURL('image/jpeg', quality);
        const data = url.slice(url.indexOf(',') + 1);
        if (data.length <= max) return { mimeType: 'image/jpeg', data, width: c.width, height: c.height, quality };
        if (data.length < smallest) { smallest = data.length; last = c.width + 'x' + c.height; }
      }
    }
    throw new Error('the image is over ' + Math.round(max / 1024) + ' KB of base64 at every quality down to ' + last + ' (smallest ' + Math.round(smallest / 1024) + ' KB); the relay carries ' + (MCP_FRAME_MAX / 1024) + ' KB a frame');
  },

  async read(input) {
    const i = input || {};
    if (i.screen !== undefined) {
      if (i.screen !== 'image' && i.screen !== 'png') throw new Error('screen must be "image" (png is accepted as an alias), got ' + JSON.stringify(i.screen));
      return { ok: true, ...(await this.screen()) };
    }
    if (i.window === undefined) return this.overview();
    const rec = this.find(i.window);
    const body = rec.el.querySelector('[data-body]') || rec.el.querySelector('.body');   // a renderer may rename the body's class (the chat's is chat-app)
    if (!body) throw new Error('the window "' + rec.spec.title + '" has no body');
    const head = { id: rec.id, app: this.appId(rec), title: String(rec.spec.title), minimized: rec.el.classList.contains('min') };
    return { ok: true, window: { ...head, ...(i.dom ? this.dom(body) : this.text(body)) } };
  },
};

/* ---------- the workspace tree, for list_files and search_file ----------

   apps/ and data/ are directories on disk; system/ is the OS: what the
   loader boots is OS_FILES whether or not a copy is stored, so the listing
   is the loader's list merged with what the folder holds, each file saying
   which copy boots next and which one this page ran. A miss is refused
   naming what the parent holds — an agent guessing at system/os.js finds
   the kernel/ and ui/ it should have looked in.
   -------------------------------------------------------------------- */
const Files = {
  TOP: ['apps', 'data', 'system'],
  // The chat log and the machine snapshots live under system/ but are not
  // the OS: the mount rule keeps them out of /mnt, and the tools keep them
  // out of every listing, walk and read — a remote agent is not the person
  // whose chat that is.
  PRIVATE: /^system\/(chat\.json|vm-[^/]+\.state)$/,
  PRIVATE_NAME: /^(chat\.json|vm-[^/]+\.state)$/,
  isPrivate(rel) { return this.PRIVATE.test(this.norm(rel)); },
  refusePrivate(rel) { if (this.isPrivate(rel)) throw new Error(this.norm(rel) + ' is not readable through the tools: the chat log and the machine snapshots are the person\'s, not the OS'); },
  SKIP: /\.(state|png|jpe?g|gif|webp|zip|gz|tgz|wasm|bin|iso|pdf|woff2?|ttf)$/i,
  SKIP_BYTES: 1024 * 1024,
  HITS_MAX: 60,

  norm(path) { return String(path == null ? '' : path).trim().replace(/^\/+/, '').replace(/\/+$/, ''); },
  parts(rel) {
    if (rel === '') return [];
    const parts = rel.split('/');
    if (parts.some(p => p === '..' || p === '.' || !p)) throw new Error('bad path: ' + rel + ' (paths are relative to the workspace: apps/, data/, system/)');
    return parts;
  },

  async dirHandle(parts) {
    let dir = Workspace.root;
    try { for (const seg of parts) dir = await dir.getDirectoryHandle(seg); }
    catch (e) { if (e.name === 'NotFoundError' || e.name === 'TypeMismatchError') return null; throw e; }
    return dir;
  },

  // The entries of one directory, or a throw naming what its parent holds.
  async entries(rel) {
    if (!Workspace.open) throw new Error('no workspace is open');
    const parts = this.parts(rel);
    if (!parts.length) return this.TOP.map(name => ({ name, kind: 'dir', source: 'stored' }));
    if (!this.TOP.includes(parts[0])) throw new Error('not found: ' + rel + ' — the workspace has: ' + this.TOP.map(t => t + '/').join(', '));
    if (parts.length > 1 && (Workspace.systemFile(rel) || await this.isFile(rel))) throw new Error(rel + ' is a file, not a directory: read_file or search_file it');
    const dir = await this.dirHandle(parts);
    const out = [];
    if (dir) for await (const [name, h] of dir.entries()) {
      if (parts[0] === 'system' && parts.length === 1 && this.PRIVATE_NAME.test(name)) continue;
      if (h.kind === 'directory') out.push({ name, kind: 'dir', source: 'stored' });
      else { const f = await h.getFile(); out.push({ name, kind: 'file', source: 'stored', size: f.size, modified: f.lastModified }); }
    }
    if (parts[0] === 'system') await this.systemEntries(parts.slice(1).join('/'), out, !!dir || parts.length === 1);
    else if (!dir) throw new Error(await this.missing(rel));
    return out.sort((a, b) => a.name.localeCompare(b.name));
  },

  // OS_FILES under system/: a loaded file is listed with or without a copy.
  async systemEntries(sub, out, exists) {
    const prefix = sub ? sub + '/' : '';
    const loaded = OS_FILES.filter(f => f.startsWith(prefix));
    if (!loaded.length && !exists) throw new Error(await this.missing('system/' + sub));
    for (const f of loaded) {
      const rest = f.slice(prefix.length);
      if (rest.includes('/')) {
        const name = rest.split('/')[0];
        if (!out.some(e => e.name === name)) out.push({ name, kind: 'dir', source: 'served' });
        continue;
      }
      const stored = await Workspace.readStoredSystem(f);
      const entry = out.find(e => e.name === rest) || (out.push({ name: rest, kind: 'file', source: 'served' }), out[out.length - 1]);
      entry.loads = true;
      entry.source = stored !== null && stored.trim() ? 'stored' : 'served';
      entry.booted = window.__vibeosBoot.files[f];
      if (stored !== null && !stored.trim()) entry.note = 'blank copy: retired, the served file boots';
    }
  },

  // "not found: X — <parent> has: a, b/" walking up to the nearest directory that exists.
  async missing(rel) {
    const parts = this.parts(rel);
    for (let n = parts.length - 1; n >= 0; n--) {
      const parent = parts.slice(0, n).join('/');
      let names;
      try { names = (await this.entries(parent)).map(e => e.name + (e.kind === 'dir' ? '/' : '')); } catch { continue; }
      return 'not found: ' + rel + ' — ' + (parent ? parent + '/' : 'the workspace') + ' has: ' + (names.join(', ') || 'nothing');
    }
    return 'not found: ' + rel;
  },

  async walk(rel, out = []) {
    for (const e of await this.entries(rel)) {
      const path = rel ? rel + '/' + e.name : e.name;
      if (e.kind === 'dir') await this.walk(path, out);
      else out.push({ path, size: e.size, source: e.source });
    }
    return out;
  },

  globRe(glob) {
    const re = glob.split('/').map(seg => seg === '**' ? '(?:.*)' : seg.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]')).join('/').replace(/\(\?:\.\*\)\//g, '(?:.*/)?');
    return new RegExp('^' + re + '$');
  },

  // One file, every file under a directory, or a glob's matches — as paths.
  async resolve(spec) {
    const rel = this.norm(spec);
    if (/[*?]/.test(rel)) {
      const segs = rel.split('/');
      const fixed = []; for (const s of segs) { if (/[*?]/.test(s)) break; fixed.push(s); }
      const files = await this.walk(fixed.join('/'));
      const re = this.globRe(rel);
      const hit = files.filter(f => re.test(f.path));
      if (!hit.length) throw new Error('no file matches ' + rel + ' — ' + (fixed.length ? fixed.join('/') + '/' : 'the workspace') + ' has: ' + (await this.entries(fixed.join('/'))).map(e => e.name + (e.kind === 'dir' ? '/' : '')).join(', '));
      return { kind: 'glob', files: hit };
    }
    this.refusePrivate(rel);
    if (rel && Workspace.systemFile(rel)) return { kind: 'file', files: [{ path: rel, size: (await Workspace.readPath(rel)).length }] };
    const st = rel ? await this.stat(rel) : null;
    if (st) return { kind: 'file', files: [{ path: rel, size: st.size }] };
    const dir = await this.entries(rel).catch(() => null);
    if (dir) return { kind: 'dir', files: await this.walk(rel) };
    throw new Error(await this.missing(rel));
  },

  async isFile(rel) { return !!(await this.stat(rel)); },
  async stat(rel) {
    try { return await Workspace.statPath(rel); }
    catch (e) { if (e.name === 'TypeMismatchError') return null; throw e; }
  },

  // The matching runs in a worker with a deadline: a pattern with nested
  // quantifiers (^(\w+\s?)+$ on a long line that does not match) is
  // exponential, and on the main thread it froze the desktop for 50 s —
  // measured by vibeos-mcp with one search_file call from a remote agent. A
  // worker can be terminated; the main thread cannot interrupt itself.
  SEARCH_MS: 3000,
  matchInWorker(files, pattern, cap) {
    const src = `onmessage = e => { const { files, pattern, cap } = e.data; let re; try { re = new RegExp(pattern, 'i'); } catch (err) { postMessage({ error: 'bad regex: ' + err.message }); return; }
      const hits = []; let truncated = false;
      for (const f of files) { const lines = f.text.split('\\n'); for (let i = 0; i < lines.length; i++) { if (!re.test(lines[i])) continue; if (hits.length >= cap) { truncated = true; break; } hits.push({ path: f.path, line: i + 1, text: lines[i].slice(0, 200) }); } if (truncated) break; }
      postMessage({ hits, truncated }); };`;
    const url = URL.createObjectURL(new Blob([src], { type: 'text/javascript' }));
    const w = new Worker(url);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { w.terminate(); URL.revokeObjectURL(url); reject(new Error(`the pattern took longer than ${this.SEARCH_MS / 1000} s over ${files.length} file${files.length === 1 ? '' : 's'} and was stopped — a regex with nested quantifiers such as (\\w+\\s?)+ can run forever on a line that does not match; simplify it or narrow the path`)); }, this.SEARCH_MS);
      w.onmessage = e => { clearTimeout(timer); w.terminate(); URL.revokeObjectURL(url); if (e.data.error) reject(new Error(e.data.error)); else resolve(e.data); };
      w.onerror = e => { clearTimeout(timer); w.terminate(); URL.revokeObjectURL(url); reject(new Error('search worker failed: ' + (e.message || 'unknown'))); };
      w.postMessage({ files, pattern, cap });
    });
  },
  async search(spec, pattern) {
    if (typeof pattern !== 'string' || !pattern) throw new Error('pattern must be a non-empty regex string' + (pattern === '' ? ' (an empty pattern matches every line: read_file instead)' : ', got ' + JSON.stringify(pattern)));
    new RegExp(pattern, 'i');   // a bad regex is named here, before any file is read
    const { kind, files } = await this.resolve(spec);
    const texts = [], skipped = [];
    let searched = 0;
    for (const f of files) {
      if (this.SKIP.test(f.path)) { skipped.push({ path: f.path, why: 'not text' }); continue; }
      if (f.size > this.SKIP_BYTES) { skipped.push({ path: f.path, why: Math.round(f.size / 1024) + ' KB, over the 1 MB cap' }); continue; }
      searched++;
      texts.push({ path: f.path, text: await Workspace.readPath(f.path) });
    }
    const { hits, truncated } = await this.matchInWorker(texts, pattern, this.HITS_MAX);
    const out = { ok: true, path: String(spec), hits };
    if (kind !== 'file') out.files = searched;
    if (skipped.length) out.skipped = skipped;
    if (truncated) { out.truncated = true; out.note = 'stopped at ' + this.HITS_MAX + ' hits; narrow the pattern or the path'; }
    return out;
  },
};

// What the model gets back from a tool. 4000 characters, cut silently, was a
// cap from the one-shot era that survived the tool loop: a read_file of 60 KB
// came back as its first 4000 with no sign it was cut, a search's hits
// vanished mid-list, and the model reasoned about a file it had not seen.
// The review named it as the mechanism behind app_generated/opens ≈ 5%. The
// cap is read_file's own (60 KB) and the cut says so, in the text.
const TOOL_RESULT_MAX = 60000;
function toolResultText(output) {
  const text = JSON.stringify(output);
  if (text.length <= TOOL_RESULT_MAX) return text;
  return text.slice(0, TOOL_RESULT_MAX) + `\n…[truncated: ${text.length - TOOL_RESULT_MAX} more characters; narrow the request (from/to, a pattern, a path)]`;
}
// The same cap on the server's path (hosted, ChatGPT login), where a result
// rides as JSON. It was uncapped there: a vm_exec that printed megabytes (about 2.3 MB by the route's own estimate) went
// into the next hosted step whole, whose worst case (458 credits) outran a
// balance of 453, and the person got the out-of-credits wall with most of
// their free credits left (beads-tavc.16.19). An oversized one goes as the
// cut text, the shape the key paths already send.
function toolResultOutput(output) {
  const json = JSON.stringify(output);
  if (json === undefined || json.length <= TOOL_RESULT_MAX) return { type: 'json', value: output };
  return { type: 'text', value: toolResultText(output) };
}

// reload_os kills the page mid-turn, so whatever the model says after it never
// arrives. The note it passed is parked here and the next boot's chat reads it.
const RELOAD_NOTE = 'vibeos-reload-note';

// os.js is a classic script and the loader boots the stored copy as one; a
// function body parses the same text, so this catches a syntax error before it
// costs a failed boot and a recovery. Nothing runs: new Function only compiles.
function parseError(js) {
  try { new Function(js); return null; }
  catch (e) { return e.name + ': ' + e.message; }
}

// An app is an ES module, which new Function rejects on its `export`. The
// export keywords are dropped for the check only — the file that is saved is
// untouched — so a truncated or unbalanced module is caught before launch.
// apt and wget redraw a progress line with bare carriage returns; painted as
// text, every redraw survived and "Reading package lists... 0%Reading package
// lists... 60%..." filled the Terminal. A \r starts the line over, as on a tty.
function crCollapse(text) {
  return String(text).split('\n').map(l => l.slice(l.lastIndexOf('\r') + 1)).join('\n');
}

function moduleParseError(js) {
  const asScript = String(js)
    .replace(/\bexport\s+default\s+/g, 'const __vibeos_default = ')
    .replace(/\bexport\s+(?=(const|let|var|function|class|async)\b)/g, '')
    .replace(/\bexport\s*\{[^}]*\}\s*(?:from\s*['"][^'"\n]*['"])?\s*;?/g, '')
    .replace(/\bexport\s*\*\s*(?:as\s+\w+\s+)?from\s*['"][^'"\n]*['"]\s*;?/g, '')
    .replace(/^\s*import\s+(?:[^'";]*?from\s*)?['"][^'"\n]*['"]\s*;?/gm, '');
  return parseError(asScript);
}

// A kernel file is a classic script, a ui file an ES module; each is checked
// the way the loader will read it. Any other path is not checked.
function systemSyntaxError(path, text) {
  const file = Workspace.systemFile(path);
  if (!file || !file.endsWith('.js')) return null;
  return file.startsWith('ui/') ? moduleParseError(text) : parseError(text);
}
function applyNote(path) {
  const file = Workspace.systemFile(path);
  if (!file) return 'saved';
  return file.startsWith('ui/') ? 'saved — call reload_ui to apply it live' : 'saved — call reload_os to apply';
}

const CUT_OFF = "the model's reply was cut off at the token limit (16000) before it finished; ask for something smaller, or for the app in parts";

/* Read a JSON reply, or say what came back instead. Vercel answers a request
   body over 4.5 MB with a 413 as text/plain before the route ever runs, so
   `await r.json()` on it surfaced "Unexpected token 'R'" — a parse error for a
   size limit. The status and the first line of the body name the real cause. */
// A pasted key talks to the provider from the page, so a request that got no
// answer at all reaches us as the browser's bare TypeError: "Failed to fetch"
// (Chrome), "Load failed" (Safari), "NetworkError when attempting to fetch
// resource." (Firefox). None of those says what happened or what to do
// (tavc.26: 2 in a row for one device, then nothing). The words say it, and
// the error carries provider and status (0: no answer) for gen_failed.
const PROVIDER_HOSTS = { openai: 'api.openai.com', anthropic: 'api.anthropic.com' };
async function providerFetch(provider, url, init) {
  const host = PROVIDER_HOSTS[provider];
  if (!host) throw new Error('providerFetch: no host for provider ' + provider);
  try { return await fetch(url, init); }
  catch (e) {
    if (e?.name === 'AbortError') throw e;
    throw Object.assign(new Error(`Couldn't reach ${host}: the browser got no answer at all. The network dropped, or an extension, firewall or VPN blocked the request. Check your connection and send again.`), { provider, status: 0, cause: e });
  }
}
// The provider's own words, with its status and error code on the error.
function providerError(provider, r, j, prefixed) {
  const words = j.error?.message || (prefixed ? 'request failed' : provider + ' returned ' + r.status);
  return Object.assign(new Error(prefixed ? `${provider} ${r.status}: ${words}` : words),
    { provider, status: r.status, code: String(j.error?.code || j.error?.type || '') });
}

async function jsonOf(r, who) {
  const text = await r.text();
  try { return JSON.parse(text); }
  catch { throw new Error(`${who} returned ${r.status}: ${text.trim().slice(0, 200) || '(empty body)'}`); }
}

/* ---------- bring your own agent ---------------------------------------

   The alternative login. Claude Code, Cursor or Codex runs `npx vibeos-mcp
   --token <token>` and drives this desktop with its own model and its own
   subscription; vibeOS supplies the tools and the machine. A tab cannot
   listen, so both ends dial the relay (app/api/mcp/[token]) and it pairs them
   by token and copies frames. The contract between the two ends is in
   the README of github.com/caffeinum/vibeos-mcp; the relay reads none of it but the hello.

   The token is root on this desktop — edit_file on system/kernel/*.js and
   vm_exec are in the tool set — so it lives in a module variable, never in
   storage or a URL, is minted here with getRandomValues, and dies with the
   tab. Revoke closes the socket, forgets it, and tells the relay so the
   package holding it gets 4003 and then 4002 on every call.

   Transport-agnostic on purpose: RemoteBridge speaks frames to whatever
   RemoteSocket dials. Today that is the vibeos.sh relay (or the URL under
   `vibeos-mcp-relay` in localStorage — the e2e's local relay); a local helper
   on 127.0.0.1 is one more URL, not a second bridge.
   -------------------------------------------------------------------- */

let remoteToken = null;
// The token's home for the life of the TAB: sessionStorage is per tab and
// gone when it closes, the same lifetime a module variable had — but it
// survives reload_os, which a module variable did not, so an agent that
// edited the kernel and reloaded read "revoked" for its own reload. The
// keep flag is set by reload_os alone: pagehide without it (a close, a
// hand reload) still revokes, and a boot without it does not resume — a
// duplicated tab (Chrome's Duplicate, window.open(location.href)) gets a
// copy of sessionStorage, token included, and used to dial with it, kick
// the original to 4001 and revoke the token when it closed.
// aleks, 2026-09-04: "so i need to reconnect mcp if i come back next day?" — no.
// The token is remembered in this browser for seven days (localStorage, with
// its expiry), so tomorrow's tab pairs with yesterday's `claude mcp add` line
// untouched; the relay needs nothing, its rows are per connection. Forget
// this agent (the pane) or the expiry end it; a closed tab does not. Two tabs
// of one browser share the record, so a boot first asks on a BroadcastChannel
// whether a live tab already holds the pairing and, if one answers, offers
// take-over instead of displacing it silently. The reload_os keep flag stays:
// it is the one case where the SAME tab is coming back and nothing should
// ask.
const MCP_TOKEN_KEY = 'vibeos-mcp-token', MCP_AGENT_KEY = 'vibeos-mcp-agent', MCP_KEEP_KEY = 'vibeos-mcp-keep', MCP_EXPIRES_KEY = 'vibeos-mcp-expires';
const MCP_REMEMBER_MS = 7 * 24 * 3600 * 1000;
// How long the link's chat line waits for the agent to name itself: the
// relay's {paired} lands first and the package's want frame follows in ms.
const LINK_ANNOUNCE_MS = 1500;
function setRemoteToken(token) {
  remoteToken = token;
  try {
    if (token) { localStorage.setItem(MCP_TOKEN_KEY, token); localStorage.setItem(MCP_EXPIRES_KEY, String(Date.now() + MCP_REMEMBER_MS)); }
    else { for (const k of [MCP_TOKEN_KEY, MCP_AGENT_KEY, MCP_EXPIRES_KEY]) localStorage.removeItem(k); }
  } catch (e) { console.warn('RemoteBridge: localStorage refused the token; the pairing will not survive this tab: ' + e.message); }
}
// The tabs of one browser tell each other who holds the pairing.
const mcpTabs = (() => { try { return new BroadcastChannel('vibeos-mcp'); } catch { return null; } })();
if (mcpTabs) mcpTabs.onmessage = e => {
  const m = e.data || {};
  // Only the tab holding THIS token answers: two tabs on two tokens are two
  // pairings, not a conflict.
  if (m.ask === 'holder' && remoteToken && m.token === remoteToken && RemoteBridge.state !== 'off' && RemoteBridge.state !== 'error') mcpTabs.postMessage({ holder: true, token: remoteToken, state: RemoteBridge.state });
  if (m.takeover && remoteToken && m.token === remoteToken) { RemoteBridge.set('error', 'another tab of this browser took over the pairing'); if (RemoteBridge.socket) RemoteBridge.socket.close(); RemoteBridge.socket = null; }
};
function anotherTabHolds(token, ms = 300) {
  return new Promise(res => {
    if (!mcpTabs) return res(false);
    let done = false; const on = e => { if (e.data && e.data.holder && e.data.token === token && !done) { done = true; mcpTabs.removeEventListener('message', on); res(true); } };
    mcpTabs.addEventListener('message', on); mcpTabs.postMessage({ ask: 'holder', token });
    setTimeout(() => { if (!done) { done = true; mcpTabs.removeEventListener('message', on); res(false); } }, ms);
  });
}

// The revoke is a hello with the token and `revoke: true` (lib/mcp-relay.ts
// revokeFrame, the same bytes): it carries the token, so it does not depend
// on the relay still holding this socket's row — the byte-exact revoke frame
// did, and on the durable relay a socket that closed right behind it raced
// its own $disconnect and lost the revoke half the time (measured 6 in 12).
const mcpRevokeFrame = token => JSON.stringify({ hello: 'tab', token, revoke: true });
// API Gateway's message limit: a larger reply closes the SENDER 1009 and the
// agent reads "peer not connected" for a result that was merely big.
const MCP_FRAME_MAX = 128 * 1024;
const MCP_TOKEN_RE = /^[0-9a-f]{64}$/;
// Durable MCP relay (infra/mcp-relay): API Gateway WebSocket + DynamoDB pairing
// rows keyed by sha256(token). Not subject to Vercel maxDuration 800 — the WS
// stays on API Gateway (~10 min idle, 2 h max; ping every 30 s). The tab only
// hits Vercel's 800 s when it fellBack to originUrl() (/api/mcp/relay).
const MCP_RELAY_URL = 'wss://2yetm9bvy2.execute-api.us-east-1.amazonaws.com/prod';

/* A pairing link: vibeos.sh/app#pair=<64 hex>[&relay=<encoded wss url>]

   The other direction of "bring your own agent": the package mints the token
   on the person's own machine and prints a link, so `claude mcp add vibeos --
   npx vibeos-mcp` is the whole setup and the desktop is what opens second.
   The pane's Pair button still mints in the tab; this is the same pairing
   reached from the other end.

   The fragment is read and REMOVED at kernel load, synchronously, before the
   bridge exists and before anything can await: a token in the address bar is
   root on this desktop sitting in the URL the person will copy, bookmark, or
   screenshot, and a fragment survives a copy-paste of the location. It never
   reaches the network on its own (a fragment is not sent), which is why the
   package puts it there rather than in the query — but it does reach every
   later reader of location.href, so the window between load and replaceState
   is the whole exposure and it is closed here, not in the boot.
   history.replaceState keeps the entry: pushState would leave the token one
   Back away.

   Parsed as key=value pairs split on &, not as a bare token: the package
   appends &relay=<encoded> when it runs off a non-default relay, and a bare
   read would take `<hex>&relay=...` as the token and fail the hex test with
   the link looking broken. An unknown key is ignored rather than refused —
   the package may add one before this file is updated.

   Accepting is NOT automatic. The link is a capability: whoever holds it is
   root on this desktop for seven days. The boot asks first (linkModal), and
   a refusal drops it. */
let pairLinkSeen = false;   // any #pair= at load, well-formed or not: the boot's first-visit offer stands down
let pendingLink = (() => {
  let raw = '';
  try { raw = location.hash || ''; } catch { return null; }
  if (!raw || raw.indexOf('pair=') === -1) return null;
  pairLinkSeen = true;
  const params = new URLSearchParams(raw.replace(/^#/, ''));
  const token = params.get('pair');
  // Strip the fragment whatever we make of it: a malformed pair= is still a
  // secret someone typed, and leaving it in the bar helps nobody.
  try { history.replaceState(null, '', location.pathname + location.search); }
  catch (e) { console.warn('vibeOS: could not remove the pairing token from the address bar: ' + e.message); }
  if (!token || !MCP_TOKEN_RE.test(token)) {
    if (token) console.error('vibeOS: the pairing link carried a token that is not 64 hex; ignored');
    return null;
  }
  let relay = params.get('relay') || '';
  // Only ws/wss, and only a URL that parses: the relay carries every frame of
  // the session, so a link that names one is naming where this desktop's
  // traffic goes. It is shown in the warning for that reason.
  if (relay) {
    let u = null;
    try { u = new URL(relay); } catch { u = null; }
    if (!u || (u.protocol !== 'wss:' && u.protocol !== 'ws:')) {
      console.error('vibeOS: the pairing link named a relay that is not a ws/wss URL; ignored');
      relay = '';
    }
  }
  return { token, relay };
})();


// A WebSocket that redials in place, the shape of RelaySocket (machine.js)
// without the WISP stream bookkeeping.
//
// **Which relay, which timeout:** RemoteBridge dials MCP_RELAY_URL (API
// Gateway + DynamoDB) by default. That socket is held by API Gateway, not
// inside a Vercel function — limits are ~10 min idle (30 s keepalive
// mitigates) and a 2 h maximum connection, not maxDuration 800. If the
// durable dial never opens, fallBack() switches to this page's
// originUrl() (/api/mcp/relay on vibeos.sh — same serveRelay adapter, **800 s**
// Vercel cut, in-memory pairing per instance). Redial is the same either way:
// hello first, frames held across the gap. Five failed dials, or a close the
// relay means (4001 replaced, 4003 revoked), end it; the bridge says which.
class RemoteSocket {
  // Never gives up on its own: a deploy or platform limit can cut the socket
  // while the tab still holds a token — backoff climbs to a 30 s cap and stays
  // there until 4001/4003 or close().
  static delays = [500, 1000, 2000, 5000, 10000, 30000];
  static CAP_MS = 30000;

  constructor(url, { hello, onOpen, onFrame, onGap, onEnd, onFirstFail = null, rotateMs = 0 }) {
    this.url = url;
    this.hello = hello;
    this.onOpen = onOpen; this.onFrame = onFrame; this.onGap = onGap; this.onEnd = onEnd;
    // When set, a first dial that never opens ends this socket and reports
    // there instead of redialing: the bridge uses it to fall back to another
    // relay. A drop after an open is a gap, never a fallback.
    this.onFirstFail = onFirstFail;
    this.rotateMs = rotateMs;
    this.rotateTimer = null;
    this.__inner = null;            // the native socket of the moment; a test hook, and named so
    this.opened = false;
    this.ended = false;
    this.attempt = 0;
    this.redials = 0;
    this.timer = null;
    this.held = [];
    this.dial();
  }

  dial() {
    const inner = new WebSocket(this.url);
    this.__inner = inner;
    inner.addEventListener('open', () => {
      if (inner !== this.__inner) return;
      this.attempt = 0;
      if (this.opened) this.redials++;
      this.opened = true;
      inner.send(JSON.stringify(this.hello()));
      for (const frame of this.held.splice(0)) inner.send(frame);
      clearTimeout(this.rotateTimer);
      if (this.rotateMs > 0) {
        this.rotateTimer = setTimeout(() => {
          if (inner !== this.__inner || inner.readyState !== 1) return;
          inner.close(1000, 'rotate');
        }, this.rotateMs);
      }
      this.onOpen();
    });
    inner.addEventListener('message', e => {
      if (inner !== this.__inner) return;
      const bye = RemoteSocket.byeOf(e.data);
      if (bye) this.bye(bye.code, bye.reason); else this.onFrame(e.data);
    });
    inner.addEventListener('close', e => { if (inner === this.__inner) this.closed_(e); });
  }

  // {bye, reason} from the relay (API Gateway cannot close with a custom
  // code). Read here, not in the bridge: a released socket must take its own
  // bye, and the bridge may already be dialing the next one.
  static byeOf(raw) {
    if (typeof raw !== 'string' || raw.length > 300 || !raw.startsWith('{')) return null;
    let m;
    try { m = JSON.parse(raw); } catch { return null; }
    if (!m || typeof m.bye !== 'number') return null;
    return { code: m.bye, reason: typeof m.reason === 'string' ? m.reason.slice(0, 200) : '' };
  }

  // The relay is about to end this socket (a revoke was sent on it): stop
  // reporting, never redial, and close it ourselves only if the relay's bye
  // has not arrived in `ms`. Closing right after the send raced the frame
  // against this socket's own $disconnect on the durable relay.
  release(ms) {
    if (this.ended) return;
    this.released = true;
    this.held = [];
    this.onOpen = () => {}; this.onFrame = () => {}; this.onGap = () => {}; this.onEnd = () => {}; this.onFirstFail = null;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.close(1000, 'revoked'), ms);
  }

  closed_(e) {
    if (this.ended) return;
    clearTimeout(this.rotateTimer);
    this.rotateTimer = null;
    if (this.released) { this.ended = true; clearTimeout(this.timer); return; }
    const meant = e.code === 4001 || e.code === 4003;
    if (meant) {
      this.ended = true;
      this.held = [];
      this.onEnd({ code: e.code, reason: e.reason, gaveUp: false });
      return;
    }
    if (!this.opened && this.onFirstFail) {
      this.ended = true;
      this.held = [];
      this.onFirstFail();
      return;
    }
    const delay = RemoteSocket.delays[Math.min(this.attempt, RemoteSocket.delays.length - 1)];
    if (this.attempt === 0) this.onGap();
    else this.onGap(this.attempt, delay);
    this.attempt++;
    this.timer = setTimeout(() => { this.timer = null; this.dial(); }, delay);
  }

  get open() { return !this.ended && this.__inner.readyState === 1; }

  // The relay meant to end this socket but cannot say so in the close code
  // (API Gateway closes every socket 1000): a {bye, reason} frame arrives
  // first and is final exactly as that close code would be.
  bye(code, reason) {
    if (this.ended) return;
    this.ended = true;
    clearTimeout(this.timer);
    clearTimeout(this.rotateTimer);
    this.rotateTimer = null;
    this.held = [];
    if (this.__inner.readyState < 2) this.__inner.close(1000, 'bye');
    this.onEnd({ code, reason, gaveUp: false });
  }

  send(frame) {
    if (this.ended) throw new Error('RemoteSocket: send after close');
    if (this.open) this.__inner.send(frame); else this.held.push(frame);
  }

  close(code, reason) {
    if (this.ended) return;
    this.ended = true;
    clearTimeout(this.timer);
    clearTimeout(this.rotateTimer);
    this.rotateTimer = null;
    this.held = [];
    if (this.__inner.readyState < 2) this.__inner.close(code, reason);
  }
}

const RemoteBridge = {
  RELAY_KEY: 'vibeos-mcp-relay',
  awsUrl: MCP_RELAY_URL,
  // Set when the durable relay's first dial never opened; every later dial
  // goes to this origin's /api/mcp/relay until the page reloads.
  fellBack: false,
  // True when this tab dial uses originUrl() (Vercel 800 s MCP relay) because
  // the durable URL never opened — not the common production path; tracked as
  // mcp_relay_fallback.
  KEEPALIVE_MS: 30000,
  // Pairing stays up while pongs keep arriving (~30 s ping). Only a missed
  // pong (or revoke / 4001) ends the tab side — not platform idle while active.
  PONG_MS: 75000,
  // API Gateway hard-max is 2 h; rotate the tab socket in place before that so
  // the same token re-helloes without the agent reading peer-not-connected.
  APIGW_ROTATE_MS: 110 * 60 * 1000,
  // Degraded origin fallback only: Vercel maxDuration 800 s — rotate before cut.
  VERCEL_ROTATE_MS: 11 * 60 * 1000,
  instance: null,
  // off | pairing | waiting | connected | error. `detail` is the agent's name
  // when connected, the message when error, the reason while pairing.
  state: 'off',
  detail: '',
  socket: null,
  agentName: '',
  // Whether the agent's MCP client declared the sampling capability, from
  // its want frame: with it, its model powers api.ai for a tab that has
  // none of its own (Gen.viaAgent, CAP.supports.ai). false whenever no
  // agent is connected.
  sampling: false,
  calls: 0,
  relayErrors: 0,
  keepalive: null,
  listeners: new Set(),

  on(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); },
  emit() { this.listeners.forEach(fn => { try { fn(this.state, this.detail); } catch (e) { console.error('RemoteBridge listener failed:', e); } }); },
  set(state, detail = '') {
    if (state === this.state && detail === this.detail) return;
    const left = this.state === 'connected' && state !== 'connected';
    if (left) this.flushPaired();
    this.state = state; this.detail = detail;
    // Leaving 'connected' — the agent gone (4002), displaced (4001), revoked,
    // a gap — ends what the agent owed: an ask in flight cannot be answered
    // (its reply would meet a relay with no tab), and sampling is nobody's.
    if (left) { this.sampling = false; this.failAsks('the agent is no longer connected (' + state + (detail ? ': ' + detail : '') + ')'); }
    this.emit();
  },

  get token() { return remoteToken; },
  // True when the relay socket is open and the last frame said an agent is
  // paired — not merely `state === 'connected'`, which lags a dead socket
  // (Safari background, a gap before pong fires) and made the pill green while
  // the agent read "peer not connected".
  live() { return this.state === 'connected' && Boolean(this.socket && this.socket.open); },
  command() {
    if (!remoteToken) throw new Error('RemoteBridge.command: no token — pair first');
    // The whole `claude mcp add` line, not the bare npx command: a stdio mcp
    // server run by hand in a terminal just waits for a client and looks hung
    // (aleks tried exactly that). Cursor and codex take the same npx part.
    // `--relay` names the relay THIS tab is on: the package's default is the
    // origin relay, and a tab on the durable relay would never meet it.
    // vibeos-mcp 0.1.8+ defaults to the durable relay, so the line carries
    // --relay only when this tab is somewhere else (the origin fallback, or
    // the e2e's local relay); a shorter line is one fewer thing to get wrong.
    const relay = this.relayUrl();
    return 'claude mcp add vibeos -- npx vibeos-mcp --token ' + remoteToken + (relay === this.awsUrl ? '' : ' --relay ' + relay);
  },

  mint() {
    const bytes = crypto.getRandomValues(new Uint8Array(32));
    const hex = [...bytes].map(b => b.toString(16).padStart(2, '0')).join('');
    if (!MCP_TOKEN_RE.test(hex)) throw new Error('minted a token that is not 64 hex');
    return hex;
  },

  override() {
    try { return localStorage.getItem(this.RELAY_KEY) || null; } catch { return null; }
  },
  originUrl() { return (location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/api/mcp/relay'; },
  // container | broken | override | aws | origin — which relay the next dial
  // goes to. A container's declaration outranks a stored override: the override
  // is a value a PREVIOUS session left in this profile, and a container exists
  // so that a pairing does not leave the box. Letting stale localStorage move a
  // self-hosted pairing onto someone else's relay is a migration nobody chose.
  get relay() {
    if (this.containerDeclared()) return this.containerRelay() ? 'container' : 'broken';
    return this.override() ? 'override' : this.fellBack ? 'origin' : 'aws';
  },
  toolsFrame() {
    return { tools: MCP_TOOL_SCHEMAS, instructions: MCP_INSTRUCTIONS };
  },

  // What the container (image-bases.js) declared, if anything. A string only;
  // anything else is a broken build and is refused loudly rather than dialed.
  //
  // An origin-relative path is the form the IMAGE writes, and it has to be:
  // the build cannot know the host and port the container will be published
  // on. `docker run -p 8080:3000`, a LAN address, or a TLS reverse proxy all
  // change it, and a baked absolute URL is then wrong in the worst way — the
  // tab dials a port on WHOEVER IS LOOKING while the pane says "this
  // container's own relay". Measured: a default of ws://localhost:5210 on a
  // container published to 5314 dials 5210 and reports itself as 'container'.
  // So a leading "/" is resolved against location, exactly as originUrl()
  // does. An absolute ws/wss URL is still accepted, for an operator who is
  // terminating TLS somewhere this page cannot infer.
  // Whether a container declared a relay AT ALL, valid or not. The difference
  // matters: an absent declaration is the hosted page, and a present but
  // unusable one is a broken image, which must fail closed rather than quietly
  // behave like the hosted page and dial our AWS.
  containerDeclared() {
    return typeof window !== 'undefined' && typeof window.__vibeosRelayDefault === 'string'
      && window.__vibeosRelayDefault !== '';
  },
  containerRelay() {
    const v = typeof window !== 'undefined' ? window.__vibeosRelayDefault : '';
    if (!v) return '';
    if (typeof v !== 'string') { console.error('vibeOS: __vibeosRelayDefault is not a string (' + JSON.stringify(v) + '); ignoring it'); return ''; }
    if (v.startsWith('/')) return (location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + v;
    if (!/^wss?:\/\//.test(v)) { console.error('vibeOS: __vibeosRelayDefault is neither a ws/wss URL nor an origin-relative path (' + JSON.stringify(v) + '); ignoring it'); return ''; }
    return v;
  },
  relayUrl() {
    // A self-contained container names its own relay and NEVER falls back to
    // ours: the image exists so that nothing leaves the box, and a fallback
    // would send a local agent's frames to our AWS on the day the local relay
    // hiccups. The hosted page declares none and behaves as before.
    //
    // Checked FIRST, ahead of the stored override, and on every path that
    // reaches here — pair, resume, reconnect. The override is whatever some
    // earlier session wrote into this profile; deferring to it would let a
    // stale value walk a self-hosted pairing onto a third party without anyone
    // choosing that. The owner of the page can still change policy on purpose;
    // this only stops it happening by accident.
    if (this.containerDeclared()) {
      const container = this.containerRelay();
      // Declared and unusable: fail closed. Falling through would mean a
      // container with a broken build silently dialing our AWS, which is the
      // one outcome this whole mechanism exists to prevent.
      if (!container) throw new Error('this container declared a relay that is not usable, and will not fall back to a public one');
      return container;
    }
    const override = this.override();
    if (override) return override;
    return this.fellBack ? this.originUrl() : this.awsUrl;
  },
  // For the pane: which relay this tab is on, in words, plus the instance.
  relayLabel() {
    const where = this.relay === 'aws' ? 'the durable relay (aws)'
      : this.relay === 'origin' ? 'this origin (degraded — Vercel 800 s cap; durable relay unreachable)'
      : this.relay === 'container' ? 'this container\u2019s own relay \u2014 nothing is sent to vibeos.sh'
      : 'the relay at ' + this.relayUrl();
    return where + (this.instance ? ', instance ' + this.instance : '');
  },

  // Pairing inside a host shell is refused: a remote agent with root on the
  // page would have root on the machine the shell runs on, not on a VM.
  refusal() {
    if (typeof window.__TAURI__ !== 'undefined') return 'not inside a host shell: this page is running with native powers, and an agent with this token would have them too — pair from a browser tab instead.';
    return null;
  },

  // The static mirror has no /api. Ask, the way runWithKey asks for the
  // prompt endpoint: a 404 on the relay's URL is "no relay here", said in
  // the pane instead of five failed dials behind a spinner.
  async available() {
    if (this.probe) return this.probe;
    // A WebSocket API answers a HEAD with 403 whatever its state: the first
    // dial is the probe, and one that never opens falls back to this origin.
    if (this.relay === 'aws') return { ok: true };
    const url = this.relayUrl().replace(/^ws/, 'http');
    let r;
    try { r = await fetch(url, { method: 'HEAD' }); }
    catch (e) { return { ok: false, reason: 'the relay at ' + url + ' did not answer: ' + e.message }; }
    if (r.status === 404) this.probe = { ok: false, reason: 'this copy of vibeOS is served without /api, so there is no relay to pair through — open vibeos.sh/app to bring your own agent.' };
    else this.probe = { ok: true };
    return this.probe;
  },

  async pair() {
    const refusal = this.refusal();
    if (refusal) { this.set('error', refusal); return false; }
    if (remoteToken) return true;
    const probe = await this.available();
    if (!probe.ok) { this.set('error', probe.reason); return false; }
    setRemoteToken(this.mint());
    this.agentName = '';
    this.pairedHow = 'pane';
    this.pairedFrom = '';
    this.set('pairing', 'dialing the relay');
    this.dial();
    return true;
  },

  // After reload_os: the token the page before left in sessionStorage is
  // this tab's, so dial with it. The durable relay kept the agent side; the
  // package redials and asks for the tools on its own, and a call it made
  // while the page was down failed with peer not connected — its retry lands.
  // The keep flag is the proof this boot is that reload: it is consumed
  // here, so a copied tab (no flag) drops the copied token instead.
  async resume() {
    let stored = null, name = '', keep = false, expires = 0;
    try {
      stored = localStorage.getItem(MCP_TOKEN_KEY); name = localStorage.getItem(MCP_AGENT_KEY) || ''; expires = Number(localStorage.getItem(MCP_EXPIRES_KEY) || 0);
      keep = sessionStorage.getItem(MCP_KEEP_KEY) === '1'; sessionStorage.removeItem(MCP_KEEP_KEY);
    } catch { return false; }
    if (!stored) return false;
    if (!MCP_TOKEN_RE.test(stored)) { setRemoteToken(null); throw new Error('the remembered pairing token is not 64 hex; dropped it'); }
    if (!expires || Date.now() > expires) { setRemoteToken(null); this.set('off', 'the remembered pairing expired after 7 days; pair again'); return false; }
    if (this.refusal()) { setRemoteToken(null); return false; }
    if (!keep && await anotherTabHolds(stored)) {
      // Another tab of this browser is paired: do not dial over it. The
      // pane offers take-over; RemoteBridge.takeOver() tells that tab to
      // step aside and dials.
      remoteToken = stored; this.agentName = name.slice(0, 80); this.heldElsewhere = true;
      this.set('error', 'another tab of this browser holds this pairing — take it over here, or use that tab');
      return false;
    }
    remoteToken = stored;
    this.agentName = name.slice(0, 80);
    this.resumed = true;
    this.pairedHow = keep ? 'reload' : 'remembered';
    track('mcp_resumed', { how: keep ? 'reload_os' : 'remembered' });
    this.set('pairing', keep ? 'resuming the pairing after a reload' : 'resuming the remembered pairing');
    this.dial();
    return true;
  },
  // A link the person opened is a pairing offer, not a pairing: whoever holds
  // that token is root on this desktop for seven days — it can edit the OS's
  // own source and run commands in its machine. So the boot asks, in those
  // words, and nothing is stored and nothing is dialed until Accept.
  get pendingLink() { return pendingLink; },
  get pairLinkSeen() { return pairLinkSeen; },
  // A link names the relay the AGENT is on — explicitly with &relay=, or by
  // its absence, which vibeos-mcp defines as a positive statement that the
  // agent is on the public default (the package omits &relay= only when it
  // dials that one). So absence is "apigw", never "unknown".
  //
  // A desktop that has its own relay (a container) therefore cannot accept a
  // link that disagrees with it: following the link would move a self-hosted
  // pairing onto our infrastructure, and ignoring the link would leave the tab
  // somewhere the agent is not. Both fail as "it just doesn't pair", so the
  // refusal is loud and carries the command that fixes it. A public tab has no
  // relay of its own and still follows a link — a self-hosted relay with the
  // hosted app is a real setup.
  linkRelayMismatch(link) {
    // A declared-but-unusable container relay refuses every link too. Returning
    // '' here would mean "no container policy", so a broken build would accept
    // a link naming our AWS — the same fail-open relayUrl() closes.
    if (this.containerDeclared() && !this.containerRelay()) {
      return 'This container declared a relay that is not usable, so it cannot pair through any relay. '
           + 'That is a fault in the image rather than in your link.';
    }
    const container = this.containerRelay();
    if (!container) return '';
    const wanted = link.relay || this.awsUrl;
    if (wanted === container) return '';
    const host = u => { try { return new URL(u).host; } catch { return u; } };
    return 'This desktop pairs through its own relay (' + host(container) + '), but the link you opened expects '
      + host(wanted) + '. Start the agent with --relay ' + container + ' (or VIBEOS_RELAY=' + container
      + ') and open the new link it prints.';
  },

  // Accept: store exactly as pair() does (7 days, the same take-over rules)
  // and dial. The relay override is written first so the dial uses it.
  acceptLink() {
    const link = pendingLink;
    if (!link) return false;
    pendingLink = null;
    const refusal = this.refusal();
    if (refusal) { this.set('error', refusal); return false; }
    if (link.relay) {
      try { localStorage.setItem(this.RELAY_KEY, link.relay); }
      catch (e) { console.warn('RemoteBridge: could not store the link relay; dialing the default: ' + e.message); }
      this.probe = null;
    }
    setRemoteToken(link.token);
    this.agentName = '';
    this.fromLink = true;
    this.pairedHow = 'link';
    this.pairedFrom = '';
    track('mcp_link_accepted', { relay: link.relay ? 'named' : 'default' });
    this.set('pairing', 'dialing the relay');
    this.dial();
    return true;
  },
  // Refuse: the token is dropped and never stored. The fragment is already
  // off the address bar, so there is nothing left to accept by accident.
  refuseLink() {
    if (!pendingLink) return false;
    pendingLink = null;
    track('mcp_link_refused');
    return true;
  },

  takeOver() {
    if (!remoteToken) return false;
    this.heldElsewhere = false;
    if (mcpTabs) mcpTabs.postMessage({ takeover: true, token: remoteToken });
    this.set('pairing', 'taking the pairing over from the other tab');
    this.dial();
    return true;
  },

  // reload_os is about to replace the page: keep the token so the next boot
  // resumes instead of revoking. Only with a token — a stale flag would
  // spare the next pairing's real close — and not one another tab took.
  keepAcrossReload() {
    if (!remoteToken || this.displaced) return false;
    try { sessionStorage.setItem(MCP_KEEP_KEY, '1'); } catch (e) { console.warn('RemoteBridge: could not flag the reload; the pairing will be revoked: ' + e.message); return false; }
    return true;
  },

  // The same token, a fresh dialer: after the relay gave up on us, without
  // making the person paste a new command into their agent.
  retry() {
    if (!remoteToken) return this.pair();
    if (this.socket) return true;
    this.set('pairing', 'dialing the relay');
    this.dial();
    return true;
  },

  dial() {
    this.displaced = false;
    this.socket = new RemoteSocket(this.relayUrl(), {
      hello: () => ({ hello: 'tab', token: remoteToken }),
      onOpen: () => {
        // Unsolicited, for an agent already waiting; the package also asks on
        // every connect of its own, and `want` is answered every time.
        this.socket.send(JSON.stringify(this.toolsFrame()));
        this.set('waiting');
        this.emit();
      },
      onFrame: raw => this.handle(raw),
      onGap: (attempt, delay) => this.set('pairing', attempt ? `the relay is unreachable (${attempt} redials); trying again in ${Math.round(delay / 1000)} s` : 'the relay dropped the socket; redialing'),
      onEnd: ({ code, reason, gaveUp }) => {
        this.socket = null;
        this.stopKeepalive();
        if (code === 4003) { setRemoteToken(null); this.set('off'); return; }
        if (code === 4001) { this.displaced = true; this.set('error', 'another tab paired with this token and took its place; revoke here, or pair again there'); return; }
        const what = 'the relay ended the socket on a code it does not mean: ' + code + (gaveUp ? ' (gave up)' : '');
        this.set('error', what);
        throw new Error('RemoteSocket: ' + what);
      },
      onFirstFail: this.relay === 'aws' ? () => this.fallBack() : null,
      rotateMs: this.relay === 'aws' ? this.APIGW_ROTATE_MS
        : this.relay === 'origin' ? this.VERCEL_ROTATE_MS
        : this.containerRelay() ? this.APIGW_ROTATE_MS
        : 0,
    });
    this.startKeepalive();
  },

  // The durable relay's first dial never opened (a network that blocks
  // execute-api, a stack that is gone): the same token, this origin's relay
  // (Vercel maxDuration 800 s — the ~13 min cut). Only a failed FIRST dial,
  // never a timeout on a call — a drop after an open is API GW 2 h / idle,
  // browser background, or Vercel 800 on the fallback path, and RemoteSocket
  // redials in place.
  async fallBack() {
    // A container named its own relay: there is nothing to fall back TO. Ours
    // is not a safety net for a self-hosted box — reaching it would be the
    // failure, not the recovery — so this says so and stops.
    if (this.containerRelay()) {
      this.socket = null;
      this.stopKeepalive();
      this.set('error', 'this container\u2019s relay (' + this.containerRelay() + ') could not be reached. vibeOS does not fall back to the hosted relay here: pairing stays inside this container.');
      return;
    }
    this.socket = null;
    this.stopKeepalive();
    this.fellBack = true;
    track('mcp_relay_fallback');
    this.set('pairing', 'the durable relay could not be reached; trying this origin');
    const probe = await this.available();
    if (!probe.ok) { this.set('error', 'the durable relay could not be reached, and ' + probe.reason); return; }
    if (!remoteToken) return;
    this.dial();
  },

  // The relay only says "peer not connected" when we send something, so a
  // frame every 30 s is how the pane learns the agent left. The package
  // ignores a frame with no id, tools or error.
  startKeepalive() {
    this.stopKeepalive();
    this.keepalive = setInterval(() => {
      if (!this.socket || !this.socket.open) return;
      this.socket.send(JSON.stringify({ ping: Date.now() }));
      // The deadline runs from the FIRST unanswered ping; a later ping must
      // not push it out, or a dead socket is never declared dead.
      if (this.pongTimer) return;
      this.pongTimer = setTimeout(() => {
        if (!this.socket || !this.socket.open) return;
        console.warn('RemoteBridge: no pong in ' + this.PONG_MS + ' ms — the socket is dead without saying so; redialing');
        track('mcp_silent');
        this.set('pairing', 'the relay went silent; redialing');
        this.socket.__inner.close();   // RemoteSocket redials on close
      }, this.PONG_MS);
    }, this.KEEPALIVE_MS);
  },
  stopKeepalive() { clearInterval(this.keepalive); this.keepalive = null; clearTimeout(this.pongTimer); this.pongTimer = null; },

  handle(raw) {
    let msg;
    try { msg = JSON.parse(raw); } catch (e) { console.error('RemoteBridge: a frame that is not JSON from the relay:', raw); return; }
    if (!msg || typeof msg !== 'object') return;
    // The pane names the instance: repaint when it arrives, since the hello
    // reply lands after 'waiting' was set and `set` dedups an unchanged state.
    if (typeof msg.instance === 'string' && msg.instance.slice(0, 16) !== this.instance) { this.instance = msg.instance.slice(0, 16); this.emit(); }
    if ('pong' in msg) { clearTimeout(this.pongTimer); this.pongTimer = null; return; }
    // API Gateway's own reply when the Lambda behind a frame failed or was
    // throttled: that frame is gone, and a call the agent sent with it will
    // hang on its side. Loud, never a no-op.
    if (typeof msg.message === 'string' && typeof msg.connectionId === 'string' && typeof msg.requestId === 'string') {
      this.relayErrors++;
      console.error('RemoteBridge: the relay dropped a frame: ' + msg.message.slice(0, 200) + ' (request ' + msg.requestId.slice(0, 64) + ')');
      track('mcp_relay_error');
      this.emit();
      return;
    }
    if ('paired' in msg) { if (msg.paired) this.connected(); else this.set('waiting'); return; }
    if (msg.want === 'tools') {
      let sampling = msg.sampling;
      if (typeof sampling !== 'boolean') { console.error('RemoteBridge: the want frame\'s sampling is not a boolean (' + JSON.stringify(sampling) + '); reading it as false — vibeos-mcp 0.1.16+ sends one'); sampling = false; }
      const changed = sampling !== this.sampling;
      this.sampling = sampling;
      this.connected(typeof msg.agent === 'string' ? msg.agent.slice(0, 80) : '');
      // `set` dedups an unchanged state: the panes and the cap watchers
      // must still hear that sampling flipped. A flip to false with an ask
      // in flight: the client that would answer it is gone (a new client
      // behind the same package), so the ask fails now, not in 125 s.
      if (changed && !sampling) this.failAsks('the agent\'s client no longer samples');
      if (changed) this.emit();
      this.socket.send(JSON.stringify(this.toolsFrame()));
      return;
    }
    if (msg.error && msg.code === 4002) { this.set('waiting'); return; }
    if (msg.id != null && typeof msg.tool === 'string') { this.call(msg); return; }
    if (msg.ask != null && !('ai' in msg)) { this.answered(msg); return; }
  },

  // An app's api.ai call through the connected agent's model (Gen.askAgent):
  // {ask: N, ai} out, {ask: N, result} | {ask: N, error} back. Refused, not
  // queued, without a connected agent; every picture is re-encoded as a
  // jpeg (Desktop.jpeg: quality stepping down, then the longest side
  // 1024 → 768 → 512) with an equal share of the frame — a refusal names
  // the picture and the share — and the whole frame is measured against the
  // relay's 128 KB before it goes. The package waits 120 s on its client
  // (a person may approve each); the tab waits a little longer and names
  // the ask, so a lost answer is a message and never a hung app.
  ASK_MS: 125000,
  askSeq: 0,
  asks: new Map(),
  askFrame(n, ai) { return JSON.stringify({ ask: n, ai }); },
  async ask(ai) {
    if (this.state !== 'connected' || !this.socket || !this.socket.open) throw new Error('no agent connected');
    if (!this.sampling) throw new Error(samplingRefusal(this.agentName));
    const images = Array.isArray(ai.images) ? ai.images : [];
    const n = ++this.askSeq;
    const text = new TextEncoder().encode(this.askFrame(n, Object.assign({}, ai, { images: [] }))).length;
    // The pictures share what the text leaves, each under the screen's cap;
    // a base64 picture is `data` plus the ~40 bytes of its own object.
    const share = images.length ? Math.floor((MCP_FRAME_MAX - text - 64 * images.length) / images.length) : 0;
    if (images.length && share < 1024) throw new Error('the ask is ' + Math.round(text / 1024) + ' KB of text with ' + images.length + ' pictures; the relay carries ' + (MCP_FRAME_MAX / 1024) + ' KB a frame');
    const pictures = [];
    const cap = Math.min(share, Desktop.IMAGE_B64_MAX);
    for (const [i, img] of images.entries()) {
      if (!img || typeof img.mime !== 'string' || typeof img.base64 !== 'string') throw new Error('ask: image ' + (i + 1) + ' of ' + images.length + ' must be { mime, base64 }');
      let j;
      try { j = await Desktop.jpeg('data:' + img.mime + ';base64,' + img.base64, cap); }
      catch (e) { throw new Error('picture ' + (i + 1) + ' of ' + images.length + ' in the ask: ' + e.message + (images.length > 1 ? ' — ' + images.length + ' pictures share the frame, ' + Math.round(cap / 1024) + ' KB each' : '')); }
      pictures.push({ mime: j.mimeType, base64: j.data });
    }
    const wire = this.askFrame(n, Object.assign({}, ai, { images: pictures }));
    const bytes = new TextEncoder().encode(wire).length;
    if (bytes > MCP_FRAME_MAX) throw new Error('the ask is ' + Math.round(bytes / 1024) + ' KB; the relay carries ' + (MCP_FRAME_MAX / 1024) + ' KB a frame');
    if (this.state !== 'connected' || !this.socket || !this.socket.open) throw new Error('no agent connected');
    const answer = new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.asks.delete(n); reject(new Error('ask ' + n + ' to ' + (this.agentName || 'the agent') + ' was not answered in ' + Math.round(this.ASK_MS / 1000) + ' s')); }, this.ASK_MS);
      this.asks.set(n, { resolve, reject, timer });
    });
    this.socket.send(wire);
    try { const r = await answer; track('mcp_ask', { ok: true }); return r; }
    catch (e) { track('mcp_ask', { ok: false }); throw e; }
  },
  answered(msg) {
    const pending = this.asks.get(msg.ask);
    if (!pending) { console.warn('RemoteBridge: an answer to ask ' + JSON.stringify(msg.ask) + ' nobody is waiting for (late, never asked, or not the number the tab sent — a string "7" is not ask 7)'); return; }
    this.asks.delete(msg.ask); clearTimeout(pending.timer);
    if (typeof msg.error === 'string') pending.reject(new Error(msg.error.slice(0, 2000)));
    else if (typeof msg.result === 'string') pending.resolve(msg.result);
    else pending.reject(new Error('the agent answered ask ' + msg.ask + ' with neither a result string nor an error'));
  },
  failAsks(why) {
    for (const [n, pending] of this.asks) { clearTimeout(pending.timer); pending.reject(new Error('ask ' + n + ' failed: ' + why)); }
    this.asks.clear();
  },

  // A client name as analytics carries it: a product name (claude-code,
  // cursor), lowercased, [a-z0-9._-] only, 40 chars; '' when there is none.
  clientName(name) { return String(name || '').toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40); },
  pairedPending: null,
  // 'wall' from the wall's own-key pane until that pairing connects (tavc.16.40).
  pairedFrom: '',
  pendingFrom: '',
  pairedTimer: null,
  flushPaired() {
    clearTimeout(this.pairedTimer); this.pairedTimer = null;
    if (!this.pairedPending) return;
    const agent = this.clientName(this.agentName);
    track('mcp_paired', { how: this.pairedPending, ...(agent ? { agent } : {}), ...(this.pendingFrom ? { from: this.pendingFrom } : {}) });
    this.pairedPending = null;
    this.pendingFrom = '';
  },

  connected(name = '') {
    if (name) { this.agentName = name; try { localStorage.setItem(MCP_AGENT_KEY, name); } catch {} }
    const label = this.agentName || 'an agent';
    // WHICH path produced this pairing. Without it the link experiment reads
    // as a number that cannot be attributed: a rise in mcp_paired could be new
    // people the link reached, or the same people who would have used the pane.
    // The relay's {paired} lands before the package's {want, agent}, so the
    // event waits for the name (LINK_ANNOUNCE_MS at most, or the pair ending)
    // and carries which client paired: the HN read could not tell (2.17.1.4).
    // Only a name this call carried ends the wait early: agentName may be the
    // stored name of the LAST client (resume reads it back), not this one.
    if (this.state !== 'connected') { this.pairedPending = this.pairedHow || 'unknown'; this.pendingFrom = this.pairedFrom; this.pairedFrom = ''; AgentActivity.connected('mcp'); clearTimeout(this.pairedTimer); this.pairedTimer = setTimeout(() => this.flushPaired(), LINK_ANNOUNCE_MS); }
    if (name) this.flushPaired();
    this.set('connected', label);
    // A link pairing lands with no pane open: the person accepted a dialog,
    // it closed, and nothing on screen said the handover happened (the pane
    // that would say it is behind Settings, which the link path never opens).
    // So the chat says it once, and names the agent — which is why it waits:
    // the relay's {paired} frame arrives before the package's want frame, so
    // the name is a beat late and announcing at the first `connected` would
    // say "an agent" for a client that does identify itself.
    if (this.fromLink && !this.announcedLink) {
      this.announcedLink = true;
      setTimeout(() => {
        this.fromLink = false;
        if (this.state !== 'connected') return;
        try { Chat.line('Paired with ' + (this.agentName || 'an agent') + ' through the link you opened. It can edit this desktop\u2019s own source and run commands in its Linux machine; Settings \u203a Capabilities ends it.'); }
        catch (e) { console.warn('RemoteBridge: could not announce the link pairing: ' + e.message); }
      }, LINK_ANNOUNCE_MS);
    }
  },

  // What the connected agent did, newest last, capped; the chat paints it as
  // the activity view when no model of its own is connected. Input is
  // summarised to one short line (a title, a command, a path) — never the
  // whole source — and every field is text on the way to the DOM.
  activity: [],
  ACTIVITY_MAX: 200,
  activityListeners: new Set(),
  onActivity(fn) { this.activityListeners.add(fn); return () => this.activityListeners.delete(fn); },
  summarise(tool, input) {
    const i = input || {};
    const pick = i.title || i.command || i.path || i.query || i.url || i.theme || (typeof i.code === 'string' ? i.code : '') || i.note || '';
    return String(pick).replace(/\s+/g, ' ').slice(0, 120);
  },
  callQueue: Promise.resolve(),
  call(msg) {
    const work = () => this._callOne(msg);
    const next = this.callQueue.then(work, work);
    this.callQueue = next.catch(() => {});
    return next;
  },
  async _callOne(msg) {
    this.calls++;
    if (this.socket?.open) this.connected();
    else if (this.state === 'connected') this.set('pairing', 'the relay socket dropped; redialing');
    this.emit();
    const t0 = Date.now();
    const entry = { at: t0, tool: String(msg.tool), what: this.summarise(msg.tool, msg.input), ok: null, ms: 0, error: '' };
    this.activity.push(entry); if (this.activity.length > this.ACTIVITY_MAX) this.activity.splice(0, this.activity.length - this.ACTIVITY_MAX);
    const result = await bridgeCall({ tool: msg.tool, input: msg.input }, 'mcp_call');
    entry.ok = !(result && result.ok === false); entry.ms = Date.now() - t0; entry.error = entry.ok ? '' : String(result.error || '').slice(0, 200);
    this.activityListeners.forEach(fn => { try { fn(entry); } catch (e) { console.error('RemoteBridge activity listener failed:', e); } });
    // The socket may have been cut or revoked while the tool ran: a held frame
    // goes out on the redial (the package answers or has already failed the
    // call by id); after a revoke there is nowhere to send and nothing owed.
    if (!this.socket) return;
    const frame = result && result.ok === false
      ? { id: msg.id, error: result.error + (result.available ? ' (available: ' + result.available.join(', ') + ')' : '') }
      : { id: msg.id, result };
    let wire = JSON.stringify(frame);
    const bytes = new TextEncoder().encode(wire).length;
    if (bytes > MCP_FRAME_MAX) {
      entry.ok = false; entry.error = 'result too big for the relay';
      wire = JSON.stringify({ id: msg.id, error: 'result is ' + Math.round(bytes / 1024) + ' KB, the relay carries ' + (MCP_FRAME_MAX / 1024) + ' KB: read a smaller range, or pipe through head' });
    }
    this.socket.send(wire);
  },

  revoke() {
    if (!remoteToken) return;
    this.flushPaired();
    track('mcp_revoked');
    const token = remoteToken;
    const s = this.socket;
    this.socket = null;
    this.stopKeepalive();
    setRemoteToken(null);
    this.agentName = '';
    // On an open socket the relay ends it (bye 4003, then the close); the
    // socket is released to take that on its own, 5 s at most.
    if (s && s.open) { s.send(mcpRevokeFrame(token)); s.release(5000); }
    else { if (s) s.close(1000, 'revoked'); this.deliverRevoke(token); }
    this.set('off');
  },

  // A revoke clicked while the socket was down used to forget the token here
  // and nowhere else: the relay kept the agent side attached, the package read
  // package read every later call as "peer not connected" — an outage, not a
  // decision — and the token stayed resolvable for anyone holding it. One
  // fresh dial carries the frame; the relay answers 4003 to both ends.
  deliverRevoke(token) {
    const ws = new WebSocket(this.relayUrl());
    ws.addEventListener('open', () => ws.send(mcpRevokeFrame(token)));
    ws.addEventListener('error', () => console.error('RemoteBridge: the relay did not take the revoke; the token is forgotten here, and the package will read peer not connected until the relay function ends'));
  },

  // pagehide: nothing to do any more. The pairing is remembered for seven
  // days, so a closed tab keeps it (the agent reads "peer not connected"
  // until a tab is back; vibeos-mcp rides that gap); reload_os keeps it by
  // the same token; Forget this agent is the explicit end.
  unload() {},
};
window.addEventListener('pagehide', () => RemoteBridge.unload());
window.addEventListener('pagehide', () => Hosted.releaseOnLeave());

/* A window app was created and its window opened: the ui's tray balloon
   and the winxp cascade listen here. Decoration only, so a listener that
   throws is a console warning and never reaches create_app's result. */
const AppEvents = {
  listeners: new Set(),
  on(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); },
  created(info) {
    this.listeners.forEach(fn => { try { fn(info); } catch (e) { console.warn('AppEvents listener failed:', e); } });
  },
};

/* The research ask's agent cohort (ui/dock.js startAsk): has an agent DONE
   something on this device, and is one working right now. Fed by
   Agent.executeTool with the same doors as agent_did (builtin, mcp; guest is
   the CLI in the machine and not an agent here) and the same DOING_TOOLS. The
   first doing call that did not answer ok:false is stamped in localStorage
   (vibeos-agent-did: {at, via}) and tracked once per device as
   agent_first_did {via} — the exposure denominator for ask_shown
   {group:'agent'}. agent_did itself stays the per-call north-star event.
   Every agent call, reads included, moves lastAt, so the ask can wait for a
   quiet tab instead of landing mid-turn. Storage that throws stamps nothing:
   no cohort. */
const AgentActivity = {
  KEY: 'vibeos-agent-did',
  lastAt: 0,
  touch(via) { if (via !== 'guest') this.lastAt = Date.now(); },
  did(via) {
    if (via === 'guest' || this.first()) return;
    try { localStorage.setItem(this.KEY, JSON.stringify({ at: Date.now(), via })); } catch { return; }
    track('agent_first_did', { via });
  },
  // The research ask's doors (beads-tavc.2.11). A device that connected a
  // model (key_added: a pasted key or a ChatGPT login) or paired an agent
  // (mcp_paired, or key_added via the modal's agent pairing) is stamped once,
  // first door wins, in vibeos-agent-door: {at, door}. door() is what the ask
  // reads: 'agent' once an agent DID something here, else the stamp, else
  // what is connected right now — a device that connected before the stamp
  // existed still counts while its key or its pairing is there.
  DOOR_KEY: 'vibeos-agent-door',
  connected(door) {
    try {
      if (localStorage.getItem(this.DOOR_KEY) !== null) return;
      localStorage.setItem(this.DOOR_KEY, JSON.stringify({ at: Date.now(), door }));
    } catch {}
  },
  door() {
    if (this.first()) return 'agent';
    let raw = null;
    try { raw = localStorage.getItem(this.DOOR_KEY); } catch {}
    if (raw !== null) {
      try {
        const v = JSON.parse(raw);
        if (v && (v.door === 'key' || v.door === 'mcp')) return v.door;
      } catch {}
      console.warn('AgentActivity: ' + this.DOOR_KEY + ' is not {at, door} (' + raw.slice(0, 60) + '); ignored');
    }
    if (Gen.forApps) return 'key';
    if (RemoteBridge.state === 'connected') return 'mcp';
    return null;
  },
  // { at, via } of this device's first doing call, or null.
  first() {
    let raw = null;
    try { raw = localStorage.getItem(this.KEY); } catch { return null; }
    if (raw === null) return null;
    try {
      const v = JSON.parse(raw);
      if (v && Number.isFinite(v.at) && typeof v.via === 'string') return v;
    } catch {}
    console.warn('AgentActivity: ' + this.KEY + ' is not {at, via} (' + raw.slice(0, 60) + '); ignored');
    return null;
  },
};

/* The keep card's trigger (ui/dock.js startKeepCard, beads-tavc.58.3): the
   first doing call on this device that MADE something — create_app, or a
   write_file / edit_file under apps/ or data/ (system/ is a restyle, not a
   thing to come back to). Stamped once in vibeos-keep-made: {at, made:
   'app'|'data', file} — file is the apps/ path for an app (what the card
   names and the next visit opens), empty for data. Fed by executeTool beside
   agent_did, the same doors (guest is not an agent here). Storage that
   throws stamps nothing: no card. */
const KeepMade = {
  KEY: 'vibeos-keep-made',
  note(call, out, via) {
    if (via === 'guest' || this.get()) return;
    let made = '', file = '';
    if (call.toolName === 'create_app') {
      if (!out || out.kind !== 'window' || typeof out.file !== 'string') return;
      made = 'app'; file = out.file;
    } else if (call.toolName === 'write_file' || call.toolName === 'edit_file') {
      const path = String((call.input && call.input.path) || '').replace(/^\/+/, '');
      if (path.startsWith('apps/')) { made = 'app'; file = path; }
      else if (path.startsWith('data/')) made = 'data';
      else return;
    } else return;
    try { localStorage.setItem(this.KEY, JSON.stringify({ at: Date.now(), made, file })); } catch {}
  },
  get() {
    let raw = null;
    try { raw = localStorage.getItem(this.KEY); } catch { return null; }
    if (raw === null) return null;
    try {
      const v = JSON.parse(raw);
      if (v && Number.isFinite(v.at) && (v.made === 'app' || v.made === 'data') && typeof v.file === 'string') return v;
    } catch {}
    console.warn('KeepMade: ' + this.KEY + ' is not {at, made, file} (' + raw.slice(0, 60) + '); ignored');
    return null;
  },
};

/* Chromium's install offer, kept for the keep card's Install button. Not
   preventDefault'ed: nothing changes for a browser the card never reaches. */
const KeepInstall = { event: null };
addEventListener('beforeinstallprompt', e => { KeepInstall.event = e; });
addEventListener('appinstalled', () => { KeepInstall.event = null; });

/* The pairing-link consent gate.

   Every string that can come from the link is textContent — the relay host
   above all, which is attacker-chosen in the case this dialog exists to
   catch. The token itself is NEVER shown: it is a secret, the person has no
   decision to make about its digits, and a dialog that prints it puts it back
   on the screen the replaceState just cleared it from.

   Accept is not the default action: Escape and the backdrop refuse, and the
   refusing button is the one focused. A dialog whose easiest exit grants root
   is not a consent dialog. */
function linkModal(link) {
  const overlay = document.createElement('div');
  overlay.className = 'key-modal-overlay';
  overlay.innerHTML = `
    <div class="key-modal link-modal" role="dialog" aria-modal="true" aria-labelledby="linkModalTitle">
      <h2 id="linkModalTitle">You are handing this agent your desktop.</h2>
      <div class="link-ra">
        <svg class="link-avatar" viewBox="0 0 48 48" aria-hidden="true"><rect x="1" y="1" width="46" height="46" rx="6" fill="#dfe9fb" stroke="#7f9db9"/><rect x="11" y="13" width="26" height="20" rx="5" fill="#3f7fe6"/><circle cx="19" cy="23" r="3" fill="#fff"/><circle cx="29" cy="23" r="3" fill="#fff"/><path d="M24 13V7" stroke="#3f7fe6" stroke-width="2"/><circle cx="24" cy="6" r="2.5" fill="#ff9c00"/><path d="M15 41c2-5 5-7 9-7s7 2 9 7" fill="#3f7fe6"/></svg>
        <div><p class="link-ra-who">An agent would like to share control of your computer.</p>
        <p class="link-ra-big">It will take it from here.</p></div>
      </div>
      <p class="small" style="margin:0">You opened a pairing link. Accepting gives the agent that made it <strong>root on this desktop for seven days</strong>: it can read and edit vibeOS's own source, run commands in its Linux machine, and read the files in your workspace.</p>
      <p class="tiny dimmer" style="margin:0">Accept only if you just started an agent yourself and expected to be sent here. You can end it any time in Settings &rsaquo; Capabilities.</p>
      <p class="tiny dimmer" id="linkRelay" hidden style="margin:0"></p>
      <p class="small link-question" style="margin:0"><strong>Do you want to let this agent take over your desktop?</strong></p>
      <div class="key-modal-actions col">
        <button type="button" class="btn" id="linkRefuseBtn">Not now</button>
        <button type="button" class="btn p" id="linkAcceptBtn">Accept &mdash; pair this desktop</button>
      </div>
    </div>`;
  // Not innerHTML: the host comes from the link.
  if (link.relay) {
    let host = link.relay;
    try { host = new URL(link.relay).host; } catch {}
    const line = overlay.querySelector('#linkRelay');
    line.textContent = 'This link routes the session through ' + host + ', not the usual vibeOS relay.';
    line.hidden = false;
  }
  document.body.appendChild(overlay);
  let offFocus = null;
  const finish = () => { document.removeEventListener('keydown', onKey); if (offFocus) offFocus(); overlay.remove(); };
  const refuse = () => { RemoteBridge.refuseLink(); finish(); Chat.line('The pairing link was not accepted. Nothing was connected.'); };
  const onKey = e => { if (e.key === 'Escape') refuse(); };
  document.addEventListener('keydown', onKey);
  overlay.onclick = e => { if (e.target === overlay) refuse(); };
  overlay.querySelector('#linkRefuseBtn').onclick = refuse;
  overlay.querySelector('#linkAcceptBtn').onclick = () => { finish(); RemoteBridge.acceptLink(); };
  // The dialog is painted at kernel load and the ui is imported after it, so
  // the chat composer's autofocus lands AFTER this and takes the keyboard:
  // measured, focus was on #msg with the overlay covering it, which means
  // typing went to the chat behind a dialog that grants root, and Escape was
  // the chat's. Focus is taken back whenever it leaves the dialog, for as
  // long as the dialog is up.
  const keepFocus = e => { if (!overlay.contains(e.target)) overlay.querySelector('#linkRefuseBtn').focus(); };
  document.addEventListener('focusin', keepFocus);
  offFocus = () => document.removeEventListener('focusin', keepFocus);
  overlay.querySelector('#linkRefuseBtn').focus();
}

// A link this desktop cannot use. Not a choice — an explanation with the
// command that fixes it. Every host and url is textContent: they come from
// the link and from the container's own build.
function linkRefusedModal(message) {
  const overlay = document.createElement('div');
  overlay.className = 'key-modal-overlay';
  overlay.innerHTML = `
    <div class="key-modal" role="dialog" aria-modal="true" aria-labelledby="linkBadTitle">
      <h2 id="linkBadTitle">That pairing link is for a different relay.</h2>
      <p class="small" id="linkBadWhy" style="margin:0"></p>
      <p class="tiny dimmer" style="margin:0">Nothing was paired and nothing was stored.</p>
      <div class="key-modal-actions col"><button type="button" class="btn p" id="linkBadOk">OK</button></div>
    </div>`;
  overlay.querySelector('#linkBadWhy').textContent = message;
  document.body.appendChild(overlay);
  let offFocus = null;
  const finish = () => { document.removeEventListener('keydown', onKey); if (offFocus) offFocus(); overlay.remove(); };
  const onKey = e => { if (e.key === 'Escape') finish(); };
  document.addEventListener('keydown', onKey);
  overlay.onclick = e => { if (e.target === overlay) finish(); };
  overlay.querySelector('#linkBadOk').onclick = () => { finish(); try { Chat.line(message); } catch {} };
  const keepFocus = e => { if (!overlay.contains(e.target)) overlay.querySelector('#linkBadOk').focus(); };
  document.addEventListener('focusin', keepFocus);
  offFocus = () => document.removeEventListener('focusin', keepFocus);
  overlay.querySelector('#linkBadOk').focus();
}

// A link beats a remembered pairing: the person just asked for this one, and
// resume() would otherwise dial yesterday's token and leave the link unused.
// Loud, never fatal: a bad stored token must not take the kernel down with it.
try {
  const link = RemoteBridge.pendingLink;
  if (link) {
    track('mcp_link_opened');
    const mismatch = RemoteBridge.linkRelayMismatch(link);
    // Refused before the dialog: there is no decision to offer. Accepting
    // could only pair with a relay the agent is not on, or move this desktop
    // onto ours.
    if (mismatch) { RemoteBridge.refuseLink(); track('mcp_link_relay_mismatch'); linkRefusedModal(mismatch); }
    else linkModal(link);
  } else RemoteBridge.resume();
} catch (e) { console.error('RemoteBridge link/resume failed: ' + e.message); }

/* What this session has already read, so the next turn does not read it again.

   Every turn used to start blind: read_file system/ui/chat.js, edit_file, and
   the NEXT turn read the same file before touching it — two of eight steps
   spent re-reading what the session had already seen, which is part of why
   turns hit the step cap. Per file the turn actually read, one entry
   { path, from, to, hash }; the next turn's first user message carries the
   list with a rule the model can act on.

   The hash is over the WHOLE file, not the slice the model was handed:
   read_file numbers every line, so an insert above the range shifts every
   number the model remembers while the slice itself still matches. A memory
   that says "you have this" about a file that moved under it is worse than no
   memory at all, so a hash mismatch is reported as changed and the entry is
   dropped. FNV-1a, the same cheap hash index.html uses for fork versioning —
   no dependency, and nothing here is a security claim.

   Session state, not the OS source and not the log: it lives in memory beside
   Chat and dies with the page, which is the honest lifetime — after a
   reload_os the model's context is gone too, so re-reading is right then. */
const Reads = {
  MAX: 20,
  entries: [],   // newest last: { path, from, to, hash, kind }

  hash(text) {
    let h = 0x811c9dc5;
    for (let i = 0; i < text.length; i++) { h ^= text.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
    return h.toString(16).padStart(8, '0');
  },

  // kind 'read' is a range the model saw in full; 'search' is matching lines
  // only, and the block says so — telling a model it has "read" lines it only
  // ever saw as scattered hits is the same lie as a stale hash.
  // One key per file however the tool spelled it: Workspace strips a leading
  // slash, so read_file 'data/x' and edit_file '/data/x' are one file, and a
  // forget keyed on the raw string missed the write that invalidated it.
  key(path) { return String(path).replace(/^\/+/, ''); },

  note(rawPath, from, to, text, kind = 'read') {
    if (typeof rawPath !== 'string' || !rawPath) throw new Error('Reads.note: path must be a non-empty string, got ' + JSON.stringify(rawPath));
    if (typeof text !== 'string') throw new Error('Reads.note: text must be a string for ' + rawPath);
    const path = this.key(rawPath);
    // A range that delivered nothing (past EOF, or one line already over the
    // reply cap) is not a read: remembering it told the model not to read a
    // file it never saw, under a backwards "lines 100-3".
    if (!(to >= from)) return null;
    const entry = { path, from, to, hash: this.hash(text), kind };
    this.entries = this.entries.filter(e => !(e.path === path && e.from === from && e.to === to && e.kind === kind));
    this.entries.push(entry);
    if (this.entries.length > this.MAX) this.entries = this.entries.slice(-this.MAX);
    return entry;
  },

  // At the moment of the write, not at the next turn's re-hash: an edit_file
  // followed by another edit_file in the same turn must not read a memory the
  // first write invalidated. Registered on Workspace.onWrite below, so every
  // path that reaches the disk — edit_file, write_file, create_app through
  // Apps.save, the chat log's own files — invalidates in one place; the tools
  // do not each have to remember to call it.
  forget(path) { const key = this.key(path); this.entries = this.entries.filter(e => e.path !== key); },

  clear() { this.entries = []; },

  /* The block for the next request. Every remembered path is re-hashed
     against what is on disk NOW — the guest, another turn or a remote agent
     may have rewritten it — and an entry that no longer matches is reported
     as changed and dropped; one whose file has gone is dropped silently
     (there is nothing to re-read). A read that throws for any other reason is
     dropped too: a memory is a convenience, never a reason to fail a turn. */
  async block() {
    if (!this.entries.length) return '';
    const kept = [], changed = [];
    for (const e of this.entries.slice()) {
      let text = null;
      try { text = await Workspace.readPath(e.path); }
      catch { text = null; }
      if (text === null) { this.forgetEntry(e); continue; }
      if (this.hash(text) !== e.hash) { this.forgetEntry(e); changed.push(e); continue; }
      kept.push(e);
    }
    if (!kept.length && !changed.length) return '';
    const range = e => `lines ${e.from}-${e.to}` + (e.kind === 'search' ? ' (matching lines only, from search_file)' : '');
    return [
      'Files you have already read in this session. Do not read them again unless you need a different range, or a line here says the file changed:',
      // "unchanged when this turn started", not "still as you read it": the
      // block is built once and rides the whole turn, and the guest or another
      // agent can rewrite the file inside it. edit_file's stale-anchor refusal
      // is the backstop; the line must not claim more than it checked.
      ...kept.map(e => `- ${e.path} ${range(e)} — unchanged when this turn started`),
      ...changed.map(e => `- ${e.path} ${range(e)} — has changed since you read it; read it again before you edit it`),
    ].join('\n');
  },

  forgetEntry(e) { this.entries = this.entries.filter(x => x !== e); },
};
Workspace.onWrite.push(path => Reads.forget(path));

const Agent = {
  // 5 was one read, one search, one edit, one reload and nothing left over for
  // a refusal; every guard below hands the model an error it should act on.
  // 8 was still too low for real work (aleks, 2026-09-07): a turn that reads a
  // kernel file, searches it, edits two places and reloads has spent half its
  // budget before it has answered anything. A turn only costs what it uses —
  // the loop returns the moment the model stops calling tools — so the ceiling
  // is a cap on the worst case, not a price paid per turn. What makes a high
  // ceiling safe is the note below: the model is told where it is and lands
  // what it has, instead of being cut off mid-edit.
  MAX_STEPS: 16,

  /* A turn that ran out of steps used to just stop, on whatever text the last
     step happened to produce: a half-finished job and no word about why. From
     NOTE_FROM on, every request carries the count and an instruction to land
     what it has — an instruction about wrapping up, not a threat: a model told
     only that it is about to be cut off abandons the edit it was mid-way
     through. The person sees the same thing in the status line, and when the
     loop does fall out of its last step the chat says so (Chat.runTurn reads
     `capped`). */
  // The last three steps, derived: a second magic number would drift from
  // MAX_STEPS the first time one of them changed.
  get NOTE_FROM() { return this.MAX_STEPS - 2; },
  stepNote(step) {
    const n = step + 1;
    if (n < this.NOTE_FROM) return '';
    const left = this.MAX_STEPS - n;
    return `You are on tool step ${n} of ${this.MAX_STEPS} for this turn. `
      + (left ? `Only ${left} more request${left === 1 ? '' : 's'} will be sent after this one. ` : 'This is the last one: nothing after it will be sent. ')
      + 'Finish what you can with the steps you have and tell the person plainly what is still undone, rather than starting anything new.';
  },
  stepStatus(step) { return `step ${step + 1} of ${this.MAX_STEPS} — wrapping up`; },

  /* One user turn, in the dialect of whichever transport carries it. Three
     transports, three shapes for the same picture: chat completions wants
     image_url with a data URL, Anthropic wants a base64 block, and the AI SDK
     wants {type:'image', image} — which the server passes through verbatim, so
     a screenshot reaches Codex without the route learning what one is.
     A text-only turn stays a plain string, so a chat with no image sends
     exactly the bytes it sent before. */
  userContent(shape, text, images) {
    if (!images || !images.length) return text;
    const textPart = text ? [{ type: 'text', text }] : [];
    if (shape === 'openai')    return [...textPart, ...images.map(i => ({ type: 'image_url', image_url: { url: i.dataUrl } }))];
    if (shape === 'responses') return [...(text ? [{ type: 'input_text', text }] : []), ...images.map(i => ({ type: 'input_image', image_url: i.dataUrl }))];
    if (shape === 'anthropic') return [...images.map(i => ({ type: 'image', source: { type: 'base64', media_type: i.mediaType, data: i.data } })), ...textPart];
    if (shape === 'sdk')       return [...textPart, ...images.map(i => ({ type: 'image', image: i.dataUrl }))];
    throw new Error('unknown message shape: ' + shape);
  },

  async callServer(body) {
    if (Gen.provider === 'hosted') return Hosted.step(body);
    await Gen.ensureOAuthFresh();
    const auth = VibeOSOAuth.oauthAuthHeaders(Gen.oauth);
    if (!auth) throw new Error('no oauth session');
    const r = await fetch('/api/openai/generate', {
      method: 'POST',
      headers: Object.assign({ 'content-type': 'application/json' }, auth),
      body: JSON.stringify(body),
    });
    const j = await jsonOf(r, 'server');
    if (!r.ok) throw new Error(j.error || ('server returned ' + r.status));
    return j;
  },

  // The composed prompt, from the server, so the browser holds no fourth copy.
  async systemPrompt() {
    const key = VM.bootedImage || VM.image;
    if (this._promptKey === key && this._prompt) return this._prompt;
    const r = await fetch(`/api/agent/prompt?image=${encodeURIComponent(key)}`);
    const j = await r.json();
    if (!r.ok || !j.prompt) throw new Error(j.error || 'could not load the agent prompt');
    this._prompt = j.prompt; this._promptKey = key;
    return this._prompt;
  },

  /* The same agent, against the user's own key, from the page.
     A pasted key used to get one-shot codegen and no tools at all: it could
     write a window, but could not look at the workspace, run anything in the
     VM, or restyle the desktop — which made "bring your own key" a visibly
     lesser product than signing in, for no reason anyone chose. */
  /* Whatever was typed while this turn ran, as messages for the next step.
     `steer` is Chat.drain: it empties the queue, turns each entry into a real
     user turn in the log, and hands the entries back here — so "no, use the
     other file" reaches the model between two tool calls instead of waiting
     for the turn to end. The entries go in after the tool results, in the
     order they were typed, with their pictures in this transport's shape. */
  steerMessages(shape, taken) {
    return taken.map(s => ({ role: 'user', content: this.userContent(shape, s.text, s.images) }));
  },

  /* Anthropic's shape, folded into the tool_result message rather than sent
     behind it: /v1/messages documents one user turn per assistant turn, and
     two user messages in a row is a shape the API is free to refuse. The
     blocks go after the tool results, in the order they were typed. */
  steerBlocks(taken) {
    return taken.flatMap(s => {
      const content = this.userContent('anthropic', s.text, s.images);
      return typeof content === 'string' ? [{ type: 'text', text: content }] : content;
    });
  },

  // Anthropic again: rather than a second user message in a row, the block
  // goes in front of the turn's own text, in the same message.
  foldMemo(memo, content) {
    return typeof content === 'string' ? memo + '\n\n' + content : [{ type: 'text', text: memo }, ...content];
  },

  async runWithKey(prompt, history, onStatus, images, steer) {
    let system;
    try { system = await this.systemPrompt(); }
    catch (e) {
      // Static hosting (the open-source mirror) has no /api. That used to mean
      // one-shot codegen with the local prompt, and it still does — the tools
      // need the endpoint, the window does not. Say which mode this is.
      onStatus?.('no agent endpoint here — one-shot mode');
      const source = await Gen.generate(prompt, history, onStatus, images);
      const title = parseTitle(source) || 'app';
      const out = await this.executeTool({ toolName: 'create_app', input: { title, source } }, onStatus);
      return { text: '', created: [out], steps: 1, oneShot: true };
    }
    const anthropic = Gen.provider === 'anthropic';
    const created = [];
    // The first user message of the turn, never the system prompt: that
    // constant is pinned byte-equal to lib/system-prompt.ts, and a block that
    // changes every turn cannot live in a pinned string. Uncached, honest.
    const memo = await Reads.block();
    let msgs = [
      ...historyWindow(history).map(h => ({ role: h.role, content: h.content })),
      ...(memo && !anthropic ? [{ role: 'user', content: memo }] : []),
      { role: 'user', content: memo && anthropic
        ? this.foldMemo(memo, this.userContent('anthropic', prompt, images))
        : this.userContent(anthropic ? 'anthropic' : 'responses', prompt, images) },
    ];
    let lastText = '';

    for (let step = 0; step < this.MAX_STEPS; step++) {
      // The note rides this request only, never `msgs`: it would otherwise
      // stack one copy per step in the thread the next request carries.
      // Last, never on the system string: both providers cache the longest
      // stable PREFIX of a request (system + tools), so a note there is a
      // cache miss on the biggest part of the request, on exactly the steps
      // where the thread is longest. Behind the thread it changes nothing
      // before it. Marked as vibeOS's, not the person's, since it rides as a
      // user turn — the same shape steering uses.
      const note = this.stepNote(step);
      if (note) onStatus?.(this.stepStatus(step));
      const res = anthropic
        ? await this.stepAnthropic(system, note ? [...msgs, { role: 'user', content: `(note from vibeOS, not the person: ${note})` }] : msgs)
        : await this.stepOpenAI(system, note ? [...msgs, { role: 'system', content: note }] : msgs);
      lastText = res.text || lastText;
      if (!res.calls.length) return { text: lastText, created, steps: step + 1 };

      const results = [];
      for (const call of res.calls) {
        const output = await this.executeTool(call, onStatus, true);
        if (call.toolName === 'create_app') created.push(output);
        results.push({ id: call.id, output });
      }
      // Only when another request will actually carry it. On the last allowed
      // step the loop falls out and `msgs` is discarded, so a drain there
      // consumed the queue, painted the steer as a real turn and answered it
      // with a reply that could not have accounted for it — delivered with no
      // answer, which is worse than late. Left queued, `finish()` flushes it
      // into the next turn.
      const more = step + 1 < this.MAX_STEPS;
      const taken = steer && more ? steer() : [];
      msgs = anthropic
        ? [...msgs, { role: 'assistant', content: res.raw },
           { role: 'user', content: [...results.map(r => ({ type: 'tool_result', tool_use_id: r.id, content: toolResultText(r.output) })),
                                     ...this.steerBlocks(taken)] }]
        : [...msgs, ...res.raw,
           ...results.map(r => ({ type: 'function_call_output', call_id: r.id, output: toolResultText(r.output) })),
           ...this.steerMessages('responses', taken)];
    }
    return { text: lastText, created, steps: this.MAX_STEPS, capped: true };
  },

  // /v1/responses, not /v1/chat/completions: on chat completions gpt-5.6
  // takes function tools only with reasoning_effort 'none', and gpt-6-astra
  // refuses 'none' outright and refuses tools with any other value — so the
  // "switch this agent to gpt-6-astra" edit left a chat that answered only
  // the provider's 400. Responses answers function calls for both (curl,
  // 2026-09-05). store:false keeps the turn off the provider's disk; the
  // reasoning items come back encrypted and go back verbatim with the tool
  // outputs so a multi-step turn keeps its thread.
  async stepOpenAI(system, msgs) {
    const r = await providerFetch('openai', 'https://api.openai.com/v1/responses', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + Gen.key },
      body: JSON.stringify({
        model: Gen.model, max_output_tokens: 16000, store: false,
        include: ['reasoning.encrypted_content'],
        instructions: system,
        input: msgs,
        tools: TOOL_SCHEMAS.map(t => ({ type: 'function', name: t.name, description: t.description, parameters: t.parameters })),
      }),
    });
    const j = await jsonOf(r, 'openai');
    if (!r.ok) throw providerError('openai', r, j, false);
    // A reply cut at the token limit used to arrive here as a tool call whose
    // arguments were half a JSON object; the parse failed silently to {} and
    // create_app then wrote an empty module that failed at import with
    // "Unexpected end of input" — a window with an error in it and nothing
    // to say why. The cause has a name; say it.
    if (j.status === 'incomplete' && j.incomplete_details?.reason === 'max_output_tokens') throw new Error(CUT_OFF);
    if (!Array.isArray(j.output)) throw new Error('openai answered with no output items (status ' + j.status + ')');
    return {
      text: j.output.filter(o => o.type === 'message').flatMap(o => o.content || []).filter(c => c.type === 'output_text').map(c => c.text).join('').trim(),
      raw: j.output,
      calls: j.output.filter(o => o.type === 'function_call').map(c => {
        let input;
        try { input = JSON.parse(c.arguments || '{}'); }
        catch (e) { throw new Error(`the model's ${c.name} call carried arguments that are not JSON (${e.message})`); }
        return { id: c.call_id, toolName: c.name, input };
      }),
    };
  },

  async stepAnthropic(system, msgs) {
    const r = await providerFetch('anthropic', 'https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': Gen.key,
                 'anthropic-version': '2023-06-01', 'anthropic-dangerous-direct-browser-access': 'true' },
      body: JSON.stringify({
        model: Gen.model, max_tokens: 16000, system, messages: msgs,
        tools: TOOL_SCHEMAS.map(t => ({ name: t.name, description: t.description, input_schema: t.parameters })),
      }),
    });
    const j = await jsonOf(r, 'anthropic');
    if (!r.ok) throw providerError('anthropic', r, j, false);
    if (j.stop_reason === 'max_tokens') throw new Error(CUT_OFF);
    const blocks = j.content || [];
    return {
      text: blocks.filter(b => b.type === 'text').map(b => b.text).join('').trim(),
      raw: blocks,
      calls: blocks.filter(b => b.type === 'tool_use').map(b => ({ id: b.id, toolName: b.name, input: b.input || {} })),
    };
  },

  // The north-star metric (beads-tavc.6): weekly devices where an agent did
  // work on 2+ days. One `agent_did {tool, via}` per DOING call that did not
  // answer ok:false — never its input, a path or a command (the same line as
  // the first-prompt notice). Reads (read_desktop, read_file, list_files,
  // search_file, list_apps) and the mailbox are not doing. `via` is the door:
  // builtin (the chat's own loops), mcp (vibeos-mcp) or guest (the CLI in
  // the machine), from bridgeCall's event name.
  DOING_TOOLS: new Set(['vm_exec', 'write_file', 'edit_file', 'create_app', 'reload_os', 'reload_ui', 'web_fetch', 'web_search']),

  /* `remember` is the built-in tool loop's own flag, not a default: the same
     executeTool is the gate for the guest CLI and for a remote agent through
     bridgeCall, and a file THEY read was recorded as the chat model's own —
     the next turn was told it had already read a file it had never seen, and
     told not to read it. Only Chat's own loops pass it. */
  async executeTool(call, onStatus, remember = false, via = 'builtin') {
    AgentActivity.touch(via);
    const out = await this.runTool(call, onStatus, remember);
    AgentActivity.touch(via);
    if (this.DOING_TOOLS.has(call.toolName) && !(out && out.ok === false)) {
      const agent = via === 'mcp' ? RemoteBridge.clientName(RemoteBridge.agentName) : '';
      track('agent_did', agent ? { tool: call.toolName, via, agent } : { tool: call.toolName, via });
      AgentActivity.did(via);
      KeepMade.note(call, out, via);
    }
    return out;
  },

  // No workspace (a private window has no storage that lasts, or a folder
  // waits to be re-granted): the file tools and the reloads answer one line
  // the model can act on. "no workspace is open" sent it round trying other
  // paths, and on hosted AI every step of that was charged for an edit that
  // could never stick (tavc.16.13: a Vista restyle cost 9-17 credits).
  NO_WORKSPACE_TOOLS: new Set(['read_file', 'search_file', 'list_files', 'edit_file', 'write_file', 'reload_os', 'reload_ui']),
  NO_WORKSPACE: "this window has no workspace (a private window keeps nothing), so the OS files can't be read or changed here and nothing would survive a reload. Don't retry with other paths or tools: tell the person to open vibeOS in a normal browser window to change the desktop. Apps made with create_app still open in this window.",

  async runTool(call, onStatus, remember) {
    const { toolName, input } = call;
    if (!Workspace.open && this.NO_WORKSPACE_TOOLS.has(toolName)) return { ok: false, error: this.NO_WORKSPACE };
    if (toolName === 'create_app') {
      const title = input.title || 'app';
      const source = input.source || '';
      onStatus?.(`creating “${title}”`);
      const target = parseTarget(source);
      if (target === 'vm') {
        if (input.icon !== undefined && input.icon !== null && String(input.icon).trim()) {
          return { ok: false, kind: 'vm', title, error: 'icon is only for // @target browser window apps; omit it for VM scripts' };
        }
        const file = parseFile(source) || 'script.sh';
        let installed = false;
        if (VM.state === 'ready') {
          try { await VM.writeText(file, source); installed = true; } catch {}
        }
        return { ok: true, kind: 'vm', title, file: '/mnt/' + file, installed, source };
      }
      const requires = parseRequires(source);
      try { parseGeometry(source); }
      catch (e) { track('lint_reject', { rule: 'geometry' }); return { ok: false, kind: 'window', title, error: e.message }; }
      const lint = lintApp(`${title} ${parseTitle(source) || ''}`, requires, source);
      if (lint) {
        track('lint_reject', { rule: lint.rule });
        return { ok: false, kind: 'window', title, error: lint.error };
      }
      // A module that does not parse would be saved to the dock, launched, and
      // die at import inside its own window. Refuse it here with the parser's
      // message so the model fixes the source instead of the person reading
      // "Unexpected end of input" in a Terminal that never existed.
      const syntax = moduleParseError(source);
      if (syntax) {
        track('lint_reject', { rule: 'syntax' });
        return { ok: false, kind: 'window', title, error: 'the module does not parse: ' + syntax };
      }
      let saved;
      try { saved = await Apps.save(title, source, input.icon); }
      catch (e) { return { ok: false, kind: 'window', title, error: e.message }; }
      if (saved.error) return { ok: false, kind: 'window', title, error: 'the app was not saved: ' + saved.error };
      paintDock();
      // Launch what was written, not what was passed: they differ when the
      // header had to be added, and the window must match the file.
      const written = saved.source || source;
      const win = launchApp({ title, name: saved.file, source: written, requires: parseRequires(written), icon: saved.icon });
      AppEvents.created({ title: String(title), file: 'apps/' + saved.file, el: win });
      const { source: _written, ...report } = saved;
      // The dock shows the header's title, not input.title: they differ
      // when the source carried its own // @title line.
      return { ok: true, kind: 'window', title, dockTitle: parseTitle(written), file: 'apps/' + saved.file, icon: saved.icon, saved: report,
               ...(saved.headerAdded?.length ? { note: `the source had no ${saved.headerAdded.map(t => '// @' + t).join(', ')} line; it was prepended so the file is a dock app and not unlisted` } : {}) };
    }
    if (toolName === 'vm_exec') {
      onStatus?.('running in vm…');
      const s = input.timeout_s;
      if (s !== undefined && !(Number.isInteger(s) && s >= 1 && s <= 600)) {
        return { ok: false, error: `timeout_s must be an integer from 1 to 600, got ${JSON.stringify(s)}` };
      }
      // A cold desktop's machine is still booting for the first 60-90 s, and an
      // agent's first command usually lands in that window. Wait for it to come
      // up instead of refusing — bounded by the image's boot budget and, when
      // the caller gave one, timeout_s — and say we waited. A machine that
      // cannot run (failed/unavailable) still errors at once, naming why.
      let waitedMs = 0;
      if (VM.state !== 'ready') {
        if (VM.state === 'failed' || VM.state === 'unavailable') {
          return { ok: false, error: `the machine is ${VM.state}${VM.detail ? ' — ' + VM.detail : ''}; it can't run commands. Open the Machine pane to retry.` };
        }
        if (VM.state === 'off') VM.ensureBoot();
        const waitMs = Math.min(VM.bootBudgetMs(), s ? s * 1000 : VM.bootBudgetMs());
        onStatus?.('waiting for the machine to boot…');
        const t0 = Date.now();
        await VM.waitForReady(waitMs);
        waitedMs = Date.now() - t0;
        if (VM.state !== 'ready') {
          const since = VM.bootStarted ? `; ${Math.round((Date.now() - VM.bootStarted) / 1000)}s since boot began` : '';
          return { ok: false, error: `the machine is still ${VM.state} after waiting ${Math.round(waitedMs / 1000)}s${since}. ${s ? 'Pass a larger timeout_s and retry' : 'Try again shortly'}, or open the Machine pane.` };
        }
      }
      // A timeout is the model's to act on, not the loop's to die of: it comes
      // back as a tool error that names the fix. The command gets the budget
      // left after any boot wait, so the total stays within timeout_s.
      try {
        const execMs = s ? Math.max(1000, s * 1000 - waitedMs) : undefined;
        const output = await VM.exec(input.command, execMs);
        return { ok: true, output: output || '', ...(waitedMs >= 1500 ? { note: `waited ${Math.round(waitedMs / 1000)}s for the machine to boot` } : {}) };
      } catch (e) {
        return { ok: false, error: e.message + (/timed out/.test(e.message)
          ? '. For an install or a build pass timeout_s (up to 600), or background it: cmd > /mnt/job.log 2>&1 & then tail the log.' : '') };
      }
    }
    if (toolName === 'web_fetch') {
      const url = String(input.url || '');
      onStatus?.('reading ' + WebTools.hostOf(url) + '…');
      track('web_fetch');
      return WebTools.fetchPage(url);
    }
    if (toolName === 'web_search') {
      onStatus?.('searching the web…');
      track('web_search');
      return WebTools.search(String(input.query || ''));
    }
    if (toolName === 'get_mailbox') {
      onStatus?.('reading the chat mailbox…');
      return Mailbox.get(input || {});
    }
    if (toolName === 'reply_mailbox') {
      onStatus?.('posting to chat…');
      return Mailbox.reply(input && input.text);
    }
    if (toolName === 'read_desktop') {
      onStatus?.('reading the desktop…');
      try { return await Desktop.read(input); }
      catch (e) { return { ok: false, error: e.message }; }
    }
    if (toolName === 'list_files') {
      onStatus?.('listing ' + (input.path || 'the workspace') + '…');
      try {
        const rel = Files.norm(input.path);
        const entries = await Files.entries(rel);
        return { ok: true, path: rel, entries, ...(rel === '' ? { note: 'apps/ holds the dock apps (a .js with a // @title header), data/ what the machine sees at /mnt, system/ the OS; list system/kernel or system/ui for the files that boot' } : {}) };
      } catch (e) { return { ok: false, error: e.message }; }
    }
    if (toolName === 'list_apps') {
      onStatus?.('listing apps…');
      const { apps, unlisted } = await Apps.list();
      // Built-ins listed too, marked. Without this the agent had no way to
      // know the Browser existed, and answered "add a Back button to the
      // browser" by editing the nearest app it could see. Unlisted files are
      // reported with their reason so "why is X not in the dock" has an
      // answer, and edit_file can add the header if the user wants it there.
      return { ok: true, apps: apps.map(a => ({ title: a.title, name: a.name, builtin: false })), unlisted, builtin: BUILTIN_APPS(), mount: MOUNT_MAPPING, unmirrored: Sync.unmirrored() };
    }
    if (toolName === 'read_file') {
      onStatus?.('reading ' + input.path + '…');
      try {
        Files.refusePrivate(input.path);
        let text;
        try { text = await Workspace.readPath(input.path); }
        catch (e) {
          // A miss names what exists, like list_files and search_file do: the
          // feedback that asked for this named read_file first.
          if (/^not found:/.test(e.message)) throw new Error(await Files.missing(input.path));
          throw e;
        }
        const lines = text.split('\n');
        const from = Math.max(1, input.from || 1), asked = Math.min(lines.length, input.to || lines.length);
        // Past the end is an error, not an empty ok: the reply used to say
        // "from 100, to 3" with no text, and the read memory below then told
        // the model not to read a file it had never seen.
        if (from > lines.length) throw new Error(input.path + ' has ' + lines.length + ' lines; from ' + from + ' is past the end');
        // The cap is on what is DELIVERED, and `to` is the last line that
        // actually went out — a whole-file read of kernel/agent.js hands over
        // about a third of it, and remembering the asked-for range as read was
        // a memory that lied about exactly the files this feature is for.
        const CAP = 60000;
        const out = [];
        let used = 0, to = from - 1;
        for (let i = from; i <= asked; i++) {
          const line = `${i}: ${lines[i - 1]}`;
          const cost = line.length + (out.length ? 1 : 0);
          if (used + cost > CAP) break;
          used += cost; out.push(line); to = i;
        }
        const truncated = to < asked;
        if (remember) Reads.note(input.path, from, to, text);
        return Object.assign({ ok: true, path: input.path, lines: lines.length, from, to, text: out.join('\n'), truncated },
          truncated ? { note: `cut at ${CAP / 1000} kB: lines ${to + 1}-${asked} were not sent, read from ${to + 1} for the rest` } : {});
      } catch (e) { return { ok: false, error: e.message }; }
    }
    if (toolName === 'search_file') {
      onStatus?.('searching ' + input.path + '…');
      try {
        const out = await Files.search(input.path, input.pattern);
        // A search that returned a file's lines is a partial read of it: the
        // model saw those lines and nothing between them, so it is remembered
        // as matching lines only.
        for (const path of new Set((out.hits || []).map(h => h.path))) {
          const lines = (out.hits || []).filter(h => h.path === path).map(h => h.line);
          if (!remember) continue;
          try { Reads.note(path, Math.min(...lines), Math.max(...lines), await Workspace.readPath(path), 'search'); } catch {}
        }
        return out;
      }
      catch (e) { return { ok: false, error: e.message }; }
    }
    if (toolName === 'edit_file') {
      onStatus?.('editing ' + input.path + '…');
      // Two edits of one file at once (the chat and a remote agent) are read →
      // replace → write each; unserialized, both matched their anchor on the
      // same text and the second write erased the first with ok:true.
      return Workspace.exclusive(input.path, async () => {
      try {
        const text = await Workspace.readPath(input.path);
        const old = String(input.old ?? '');
        const n = text.split(old).length - 1;
        if (n === 0) {
          // read_file numbers every line as "12: "; pasted back verbatim, the
          // anchor can never match. Two numbered lines is the read_file shape;
          // one could be data. Only checked when the text is not found, so a
          // file that really contains "1: a" stays editable.
          if ((old.match(/^\d+: /gm) || []).length >= 2) {
            return { ok: false, error: 'old contains read_file line-number prefixes ("12: ") — strip them, they are not in the file' };
          }
          return { ok: false, error: 'old text not found in ' + input.path + ' — read or search the file and copy it exactly' };
        }
        if (n > 1) return { ok: false, error: `old text occurs ${n} times in ${input.path}; include more context so it is unique` };
        const next = text.replace(old, () => input.new);
        const err = systemSyntaxError(input.path, next);
        if (err) return { ok: false, error: 'not saved: that edit makes ' + input.path + ' unparsable — ' + err + ' (a parse-clean edit can still fail at load; recovery covers that)' };
        await Workspace.writePath(input.path, next);
        track('edit_file', { os: /^system\//.test(input.path) });
        return { ok: true, path: input.path, note: applyNote(input.path) };
      } catch (e) { return { ok: false, error: e.message }; }
      });
    }
    if (toolName === 'write_file') {
      onStatus?.('writing ' + input.path + '…');
      try { await Workspace.writePath(input.path, String(input.content ?? '')); return { ok: true, path: input.path }; }
      catch (e) { return { ok: false, error: e.message }; }
    }
    if (toolName === 'reload_ui') {
      if (!Workspace.open) return { ok: false, error: 'no workspace is open' };
      const forked = await Workspace.forkedSystem('ui/');
      if (!forked.length) return { ok: false, error: 'nothing to reload: no system/ui/*.js has been edited (a system/kernel or os.css edit needs reload_os)' };
      onStatus?.('reloading the ui…');
      const r = await UI.reload();
      // Said in the chat by the kernel, not only in the tool result: the
      // model's next words may not repeat an error, and the person should
      // see that the ui they are looking at is still the old one.
      if (!r.ok) { track('reload_ui_refused'); Chat.line('reload_ui refused: ' + r.error, true); return r; }
      track('reload_ui', { ms: r.ms, repainted: r.repainted });
      Chat.line(`ui reloaded in ${r.ms} ms: ${forked.join(', ')} · ${r.repainted} window${r.repainted === 1 ? '' : 's'} repainted`);
      return { ok: true, ...r, files: forked, note: 'the ui was replaced in place: the machine, the workspace, the chat and this turn are untouched; no reload_os needed' };
    }
    if (toolName === 'reload_os') {
      if (!Workspace.open) return { ok: false, error: 'no workspace is open' };
      const forked = await Workspace.forkedSystem();
      if (!forked.length) return { ok: false, error: 'nothing to reload: no system/kernel/*.js, system/ui/*.js or system/os.css has been edited' };
      const note = String(input.note ?? '').trim();
      try { localStorage.setItem(RELOAD_NOTE, JSON.stringify({ note, files: forked, at: Date.now() })); } catch {}
      onStatus?.('reloading the desktop…');
      window.__vibeosIntentionalUnload = true;   // our own reload must not trip the leave-page guard
      // The page is going away and the queue is memory only: say what was
      // dropped, so the person retypes it instead of waiting for an answer
      // to a message no boot will ever carry.
      Chat.dropQueue('the desktop is reloading ' + forked.join(' and '));
      const pairing = RemoteBridge.keepAcrossReload();
      // A guest write still on its way to the workspace is saved first: on
      // unkernel /mnt does not survive the reload (beads-tavc.66.7).
      // And the guest's own disk is flushed, or a file written just before the
      // reload comes back empty (beads-tavc.70.4).
      setTimeout(() => Promise.all([
        Promise.resolve(typeof Sync !== 'undefined' && Sync.drain()).catch(() => {}),
        Unkernel.on ? Unkernel.flush() : null,
      ]).finally(() => location.reload()), 400);
      return { ok: true, note: 'reloading ' + forked.join(' and ') + ' — this turn ends here; the chat shows your note after boot' + (pairing ? '; the vibeos-mcp pairing resumes after boot, so call again once the page is back' : ''), reloading: forked, pairing: pairing ? 'kept' : 'none' };
    }
    throw new Error('unknown tool: ' + toolName);
  },

  async run(prompt, history, onStatus, images, steer) {
    // Sent as messages from the first step, not {prompt, history}: the server
    // builds the same array from those two, but only a string prompt fits
    // through them, and an image needs the SDK's content-part shape.
    // The picture lives in this turn only — history carries a marker — but it
    // does ride along on every tool step of this run: the API is stateless, and
    // a model that called list_files first still has to see the screenshot to
    // build what it shows. Attachments caps what one turn can carry, so five
    // steps of it stay under the body limit.
    const memo = await Reads.block();
    let messages = [
      ...historyWindow(history).map(h => ({ role: h.role, content: h.content })),
      ...(memo ? [{ role: 'user', content: memo }] : []),
      { role: 'user', content: this.userContent('sdk', prompt, images) },
    ];
    const created = [];
    // Hosted AI holds one turn per account: the first step's reply carries
    // a signed turn token (the lease and the running balance), every later
    // step sends it back, the last step's reply drops it. A turn that ends
    // any other way lets it go here.
    let turn = null;
    try {
      return await this.runSteps(messages, onStatus, steer, created, t => { turn = t; });
    } finally {
      if (turn) Hosted.release(turn);
    }
  },

  async runSteps(messages, onStatus, steer, created, setTurn) {
    let lastText = '', turn = null;
    for (let step = 0; step < this.MAX_STEPS; step++) {
      const note = this.stepNote(step);
      if (note) onStatus?.(this.stepStatus(step));
      // As `note`, not a system message inside `messages`: the AI SDK takes
      // one there but warns about it on every request ("Use the system option
      // instead"), and the route already has a system string to append to.
      const hosted = Gen.provider === 'hosted';
      const body = Object.assign({ image: VM.bootedImage || VM.image, messages },
        note ? { note } : {},
        !hosted && Gen.codexModel ? { model: Gen.codexModel } : {},
        hosted ? Object.assign({ provider: Hosted.choice }, turn ? { turn } : {}) : {});
      const j = await this.callServer(body);
      if (hosted) { turn = j.turn || null; setTurn(turn); Hosted.liveTurn = turn; Hosted.noteStep(j); }
      lastText = j.text || '';

      if (!j.toolCalls || !j.toolCalls.length) {
        return { text: lastText, created, steps: step + 1 };
      }

      const toolResults = [];
      let reloading = false;
      for (const call of j.toolCalls) {
        const output = await this.executeTool(call, onStatus, true);
        if (call.toolName === 'create_app') created.push(output);
        if (call.toolName === 'reload_os' && output && output.ok !== false) reloading = true;
        toolResults.push({
          type: 'tool-result',
          toolCallId: call.toolCallId,
          toolName: call.toolName,
          output: toolResultOutput(output),
        });
      }

      if (j.finishReason !== 'tool-calls') {
        return { text: lastText, created, steps: step + 1 };
      }
      // reload_os replaces the page 400 ms from now: the turn ends here, as
      // its result tells the model. A next step would be cut off mid-flight
      // (charged, its reply never read) and the turn would never finish — no
      // release, no hosted_turn. Ending it lets run() release the lease and
      // the chat record the turn before the page goes.
      if (reloading) return { text: lastText, created, steps: step + 1, reloading: true };

      messages = [...messages, ...(j.responseMessages || []), { role: 'tool', content: toolResults },
                  ...this.steerMessages('sdk', steer && step + 1 < this.MAX_STEPS ? steer() : [])];
    }

    return { text: lastText, created, steps: this.MAX_STEPS, capped: true };
  },
};

/* ---------- the conversation, held by the kernel -----------------------

   The chat window paints; this owns the turns. A turn used to live in
   ChatApp's closure — its bubbles, its history, the loop it was waiting on —
   so replacing the chat window meant losing the turn in flight. Now a turn
   is Chat.send(): it appends to the log, runs the agent, records the cards
   and the reply, and announces each step to whoever is listening. A chat
   window subscribes with Chat.on and paints from Chat.turns; a reload_ui
   in the middle of a turn retires the old window, the new one paints the
   same turns with the same 'thinking…' at the end, and the reply lands in
   it when the loop returns. The log on disk (ChatLog) is unchanged: a card's
   `source` and a user turn's `shots` are in-memory only (`src`, `shots`), dropped on save.
   -------------------------------------------------------------------- */

// What the desktop can do, offered as chips under the chat intro while the
// log is empty (ui/chat.js paints them, and drops them after the first turn).
// Data in the kernel, not the ui: a forked chat.js offers the same three and
// scripts/e2e/example-prompts.mjs sends each through the chat and asserts the
// outcome on the desktop. A fourth, "Switch to use gpt-6-astra inside this
// agent by default", was dropped: the id is not one a Codex login can reach,
// so the chip left a ChatGPT desktop answering only the provider's 400.
const EXAMPLE_PROMPTS = [
  'Create an app to track my calories from webcam photos',
  'Update all UI to match Windows Vista',
  'Create app that is a Clippy in the corner of the screen',
];

// Links in what the guest prints and the agent says (aleks, 2026-10-17:
// `stripe login` in the machine prints a device-flow url that had to be
// copied by hand). Only http and https, parsed by URL, never a scheme the
// text chose; the anchor is built through the DOM with the url as href and
// the text as textContent, target _blank, rel noopener. Nothing opens a tab
// but the person's click: the guest can print a link, it cannot follow one.
const Links = {
  // A url stops at whitespace, quotes, angle brackets and backticks, and
  // gives back the punctuation a sentence puts after it. A ')' stays when
  // the url opened one (wikipedia's `Foo_(bar)`).
  RE: /\bhttps?:\/\/[^\s<>"'`]+/gi,
  TRAIL: /[.,;:!?'"\]}>]+$/,
  find(text) {
    const out = [];
    for (const m of String(text).matchAll(Links.RE)) {
      let url = m[0].replace(Links.TRAIL, '');
      while (url.endsWith(')') && (url.split('(').length < url.split(')').length)) url = url.slice(0, -1).replace(Links.TRAIL, '');
      const href = Links.href(url);
      if (href) out.push({ start: m.index, end: m.index + url.length, href });
    }
    return out;
  },
  // A loopback url names the machine that printed it, so a tab on the host
  // would open the person's own laptop port instead: those stay text.
  LOOPBACK: /^(localhost|.*\.localhost|127(\.\d+){3}|0\.0\.0\.0|\[::1?\])$/i,
  href(url) {
    let u;
    try { u = new URL(url); } catch { return null; }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    return Links.LOOPBACK.test(u.hostname) ? null : u.href;
  },
  anchor(href, text) {
    if (!Links.href(href)) throw new Error('Links.anchor: not an http(s) url: ' + href);
    const a = document.createElement('a');
    a.href = href; a.target = '_blank'; a.rel = 'noopener';
    if (text !== undefined) a.textContent = text;
    return a;
  },
  // The person's click on a link that is not an anchor (the Terminal's: an
  // anchor cannot be drag-selected in Chromium). Opens nothing that is not
  // http(s), and never without the click that called it.
  open(href) {
    const url = Links.href(href);
    if (!url) throw new Error('Links.open: not an http(s) url: ' + href);
    window.open(url, '_blank', 'noopener');
  },
  // text → text nodes and anchors, appended to parent.
  append(parent, text) {
    let last = 0;
    for (const l of Links.find(text)) {
      if (l.start > last) parent.appendChild(document.createTextNode(text.slice(last, l.start)));
      parent.appendChild(Links.anchor(l.href, text.slice(l.start, l.end)));
      last = l.end;
    }
    if (last < text.length) parent.appendChild(document.createTextNode(text.slice(last)));
  },
};

// "Connect your agent" in three steps (the key modal and Settings ›
// Capabilities both paint them): install the `claude mcp add` line, open the
// agent in a folder, then one of these first prompts, each copyable. Data in
// the kernel for the same reason as EXAMPLE_PROMPTS — a forked ui offers the
// same three. `which` is the `mcp_prompt_copied` property.
const CONNECT_RUN_LINE = 'cd ~/your-project && claude';
const CONNECT_PROMPTS = [
  { which: 'desktop', text: 'Look at the Desktop folder on my computer and recreate my desktop inside vibeOS.' },
  { which: 'project', text: "Read this project's files and show me what's in it as an app on my vibeOS desktop." },
  { which: 'ui', text: 'Create a custom UI on my vibeOS desktop that helps me develop this project.' },
];

// A coarse bucket as its own event name is countable: 9 failures in a day
// could be one expired key or a broken deploy, and those need different fixes.
// Never the error's words (tavc.3.10): a listed value, or 'other'.
// `err` is the thrown error when there is one: a provider's carries provider,
// status (0 for no answer) and code, so gen_failed says which provider
// answered what (tavc.26: three "no credits" read as 'other' with no status).
const FAILURE_PROVIDERS = new Set(['openai', 'anthropic', 'openai-codex', 'hosted']);
const FAILURE_CODES = new Set([
  'invalid_api_key', 'invalid_request_error', 'insufficient_quota', 'rate_limit_exceeded', 'model_not_found',
  'context_length_exceeded', 'unsupported_parameter', 'unsupported_country_region_territory', 'server_error',
  'authentication_error', 'billing_error', 'permission_error', 'not_found_error', 'request_too_large',
  'rate_limit_error', 'api_error', 'overloaded_error', 'usage_limit_reached',
  'out-of-credits', 'paused', 'needs-pro', 'hard-paywall', 'gateway-credits', 'timeout', 'server-timeout', 'network', 'lease-lost', 'bad-request',
]);
const listed = (set, value) => set.has(value) ? value : 'other';
function trackFailure(failure, err) {
  const bucket = failureBucket(failure);
  const props = { bucket };
  const provider = err?.provider || Gen.provider;
  if (provider) props.provider = listed(FAILURE_PROVIDERS, provider);
  if (Number.isInteger(err?.status)) props.status = err.status;
  const code = err?.code || err?.hostedCode;
  if (code) props.code = listed(FAILURE_CODES, code);
  track('gen_failed', props);
  track('gen_failed_' + bucket);
}
// An account out of credits is not a model problem, and Reset model cannot
// fix it: OpenAI's prepaid "You have no credits remaining…" (and the older
// insufficient_quota "exceeded your current quota"), Anthropic's 400 "Your
// credit balance is too low…", which the 400 rule below read as 'model'.
// And a ChatGPT login's plan limit, "The usage limit has been reached"
// (D2 after the hosted wall, beads-tavc.16.20): it resets on
// ChatGPT's clock, and a model reset only sent the same request again.
const NO_CREDITS = /no credits remaining|credit balance is too low|insufficient_quota|exceeded your current quota|usage limit has been reached/;
const PLAN_LIMIT = /usage limit has been reached/;
const GATEWAY_CREDITS = /out of credits on our side/;
function failureBucket(failure) {
  const msg = String(failure).toLowerCase();
  // A server that ran out of time is not the network (tavc.16.18): the
  // route's 504 says "took longer than", the platform's names
  // FUNCTION_INVOCATION_TIMEOUT, and Hosted.step words both as "took too long".
  // Our own gateway balance at 0 (tavc.95) before anything else: its line
  // names a model and credits, and it is neither the person's credits nor a model.
  return GATEWAY_CREDITS.test(msg) ? 'gateway_credits'
    : NO_CREDITS.test(msg) ? 'credits'
    : /api key|x-api-key|unauthorized|401|invalid_api_key|authentication/.test(msg) ? 'auth'
    : /took longer than|took too long|function_invocation_timeout|\b504\b/.test(msg) ? 'timeout'
    : /timed out|timeout|failed to fetch|network|econn|couldn't reach/.test(msg) ? 'network'
    : /not supported|model|400|bad request/.test(msg) ? 'model'
    : /429|rate limit|quota|insufficient/.test(msg) ? 'quota'
    : 'other';
}

const Chat = {
  turns: [],        // the log, as system/chat.json holds it, plus in-memory extras
  history: [],      // what the model is sent: the text of each turn
  pending: [],      // pictures attached and not yet sent
  running: null,    // { me, reply, status } while a turn is in flight
  starting: false,  // a turn was accepted and is reading the log; not running yet
  restored: 0,      // how many turns the load restored; the chat says so after them
  loadError: '',    // why the log could not be read
  note: null,       // a reload note with no turn to land in
  notes: [],        // { at, text, error }: transient lines, kept so a repaint shows them
  offer: null,      // { text, reply }: resend the prompt after connect
  ready: false,     // the log has been read (or failed to be)
  loaded: null,
  listeners: new Set(),

  on(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); },
  // A listener that throws is a broken window, not a broken turn: the turn
  // goes on and the error is on the console.
  emit(type, data) { this.listeners.forEach(fn => { try { fn(type, data); } catch (e) { console.error('chat listener failed on ' + type + ':', e); } }); },

  // A line that lands while a turn runs belongs to that turn: it is painted
  // before the reply, where it happened, not after it.
  line(text, error = false) {
    this.notes.push({ at: this.running ? this.turns.length - 1 : this.turns.length, text, error });
    this.emit('line', { text, error });
  },

  load() {
    if (!this.loaded) this.loaded = this.read();
    return this.loaded;
  },
  // The confirmation for a reload_os. Cleared on read so reopening the chat
  // does not repeat it; what booted comes from the loader, not the note.
  // It is the model's reply to the turn that called reload_os — that turn's
  // entry is still open in the log, so the note lands there and is history
  // the next request carries, not a line that vanishes on the boot after.
  reloadNote() {
    try {
      const raw = localStorage.getItem(RELOAD_NOTE);
      if (!raw) return null;
      localStorage.removeItem(RELOAD_NOTE);
      const { note, files } = JSON.parse(raw);
      return { note, files, source: window.__vibeosBoot && window.__vibeosBoot.source };
    } catch { return null; }
  },
  async read() {
    let restored = null;
    try { restored = await ChatLog.load(); }
    catch (e) { this.loadError = 'could not restore ' + ChatLog.PATH + ': ' + e.message; }
    const note = this.reloadNote();
    if (restored) this.turns = restored;
    // A line that landed before the log was read (Theme.verify's lost id or
    // parse error runs beside this read) was recorded at 0 and painted
    // between the intro and the first restored turn — the top of a long log,
    // out of sight. No turn can run before ready, so every note here is
    // early: it lands after the restored turns, where the person looks.
    for (const n of this.notes) n.at = this.turns.length;
    if (restored && restored.length) {
      const last = restored[restored.length - 1];
      if (note && last && last.role === 'assistant' && !last.text) {
        last.text = 'reloaded ' + (note.files || []).join(', ') + (note.note ? ' — ' + note.note : '');
        last.reload = note;
      }
      for (const t of this.turns) {
        const content = ChatLog.content(t);
        if (t.role === 'user') { if (content) this.history.push({ role: 'user', content }); }
        else if (this.history.length && this.history[this.history.length - 1].role === 'user') this.history.push({ role: 'assistant', content: content || '(the page was closed before this turn finished)' });
      }
      this.restored = this.turns.length;
      this.ready = true;
      if (note && last && last.reload === note) { await this.persist(); this.emit('loaded'); return; }
    }
    this.ready = true;
    if (note) this.note = note;
    this.emit('loaded');
  },

  saidUnsaved: false,
  persist() {
    return ChatLog.save(this.turns).then(saved => {
      if (saved || this.saidUnsaved) return;
      this.saidUnsaved = true;
      this.line('chat is not being saved: no workspace mounted');
    }, e => this.line('could not save ' + ChatLog.PATH + ': ' + e.message, true));
  },

  card(data) {
    if (!this.running) throw new Error('a card with no turn running: ' + JSON.stringify(data).slice(0, 80));
    this.running.reply.cards.push(data);
    this.persist();
    this.emit('card', { reply: this.running.reply, card: data });
  },

  async attach(files) {
    for (const f of files) {
      try {
        const img = await Attachments.prepare(f);
        Attachments.check([...this.pending, img]);
        this.pending.push(img);
      } catch (e) { this.line(e.message, true); }
    }
    this.emit('chips');
  },
  detach(i) { this.pending.splice(i, 1); this.emit('chips'); },

  /* ---- steering: what the person types while a turn is running ---------

     send used to answer a send during a turn with a line and a bare return,
     and the composer had already emptied the box — the typed text was gone.
     It never refuses silently now, and never eats the text: it says at once
     what happened to it, and the composer clears only when it was taken.

       { started: <promise of the turn> }  this text is the turn now running
       { queued: entry }                   a turn was running; it waits here
       null                                refused — the line says why and the
                                           text stays the caller's

     The queue is drained by the tool loop between steps (drain, handed in as
     `steer`), so a correction reaches the model mid-work. It is memory only,
     never system/chat.json: a queued message without the turn it was meant to
     steer arrives with no context, and the turn itself does not survive a
     reload. A drained entry is an ordinary user turn in the log from that
     moment, saved like every other.  */
  QUEUE_MAX: 5,
  queue: [],
  // Every picture that will ride in the SAME request body: the running turn's
  // own, plus each one drained into it. The per-turn cap is a cap on one body
  // (Attachments.MAX_COUNT / MAX_BYTES), and a drain appends every queued
  // entry to one request — three steers of two images each sailed past four
  // images and 3 MB with no refusal, straight into a provider 413. Kept here
  // so a steer is measured against what the turn already carries.
  turnImages: [],

  send(text) {
    text = String(text || '').trim();
    if (!text && !this.pending.length) return null;
    // Once per page, before the guards below: a send held for a connection
    // or stopped by the paywall is still the person asking (it was a turn
    // before tavc.16.11). How long the person sat before asking for anything, and
    // whether the machine had arrived by then. The text rides only the first
    // prompt this browser ever sends, only on the hosted page, under the
    // composer's notice, redacted and to Hexclave alone (FirstPrompt in
    // kernel/machine.js); a chip is recorded as its index, not its text.
    if (!this.asked) {
      this.asked = true;
      const s = Math.round(performance.now() / 1000);
      const chip = EXAMPLE_PROMPTS.indexOf(text);
      const first = FirstPrompt.take(text);
      const extra = first === null ? null : chip >= 0 ? { chip } : first ? { text: first } : null;
      track('first_prompt', { after: s < 5 ? '0-5s' : s < 15 ? '5-15s' : s < 30 ? '15-30s' : s < 60 ? '30-60s' : '60s+',
        vm: VM.state, model: Gen.available ? 'yes' : 'no' }, extra);
      this.emit('first');
    }
    // Nothing connected: nothing sends (beads-tavc.16.11). The text stays in
    // the box and is held across the sign-up trip; the card pulses. And a
    // send at 0 credits — hosted, or your own key once the free credits are
    // gone and you're not Pro — opens the paywall instead.
    if (!Connect.connected) { Connect.hold(text); return null; }
    if ((Gen.provider === 'hosted' && !Hosted.pro && Hosted.credits <= 0) || (Hosted.byoLocked && Gen.provider !== 'hosted' && (Gen.oauth || Gen.key))) {
      // A card-trial account at 0 is owed its free credits, not out of them (16.35).
      // Hosted AI paid only (tavc.95): no paid plan means the hard paywall.
      Paywall.open(Hosted.trial === 'add-card' ? 'trial'
        : Hosted.paidOnly && !Hosted.pro && Gen.provider === 'hosted' ? 'hard_paywall' : 'zero_credits');
      return null;
    }
    Connect.keep('');
    // Pictures put back after a failure can stack past the cap; refuse here
    // rather than let the body grow past what the server will take — at queue
    // time too, so a steer carrying too many is refused as it is typed.
    try { Attachments.check(this.pending); }
    catch (e) { this.line(e.message, true); return null; }
    // vibeos-mcp has no sampling path for the person's chat box: lines go to
    // the mailbox and surface on the agent's next tool call via mailbox_hint.
    if (RemoteBridge.state === 'connected' && !Gen.available) {
      if (this.running || this.starting) return this.steer(text);
      const images = this.pending.splice(0);
      this.emit('chips');
      this.starting = true;
      return { started: this.sendMailbox(text, images) };
    }
    // `starting` is the window between a send and the turn it starts: the log
    // is read first (await), and a second send in that gap used to start a
    // second turn beside the first. It is a turn in flight as far as the
    // composer is concerned, so the text is steered into it.
    if (this.running || this.starting) return this.steer(text);
    const images = this.pending.splice(0);
    this.emit('chips');
    this.starting = true;
    this.turnImages = images.slice();
    return { started: this.turnGuarded(text, images) };
  },

  async sendMailbox(text, images) {
    try {
      await this.load();
      if (!text && !images.length) return;
      await Mailbox.appendFromHuman(text, images);
      const me = { role: 'user', text, mailbox: true };
      if (images.length) {
        me.images = images.length;
        me.shots = images.map(im => im.dataUrl);
      }
      this.turns.push(me);
      await this.persist();
      this.emit('done', { reply: null, mailbox: true });
    } catch (e) {
      this.line('could not send to the agent mailbox: ' + e.message, true);
    } finally {
      this.starting = false;
    }
  },

  // Nobody awaits a turn — the composer wants its answer now, not in a
  // minute — so a throw that escapes one is said in the log rather than left
  // as an unhandled rejection on the console.
  turnGuarded(text, images) {
    return this.runTurn(text, images).catch(e => {
      this.running = null; this.starting = false;
      this.turnImages = [];
      this.line('the turn ended badly: ' + e.message, true);
      this.emit('done', { reply: null, failure: e.message });
      // A turn can throw outside finish() — runTurn awaits the log and opens
      // the chat window before any try — and a message queued against that
      // turn was stranded: painted as waiting, with nothing running, delivered
      // only on the next unrelated send and out of order. It is the next turn
      // now, the way a steer that lands after the last step is.
      this.flushQueue();
    });
  },

  // A message typed while a turn runs: painted at once as a pending user
  // line, handed to the model at the turn's next step.
  steer(text) {
    if (this.queue.length >= this.QUEUE_MAX) {
      this.line(`${this.QUEUE_MAX} messages are already waiting for the agent — it takes them at its next step`, true);
      return null;
    }
    // The cap is per request body, and this entry's pictures will be appended
    // to the running turn's request, not sent on their own.
    try { Attachments.check([...this.turnImages, ...this.queue.flatMap(e => e.images), ...this.pending]); }
    catch (e) { this.line(e.message + ' — the pictures already in this turn count', true); return null; }
    const entry = { text, images: this.pending.splice(0) };
    this.queue.push(entry);
    this.emit('chips');
    this.emit('queued', { entry });
    return { queued: entry };
  },

  /* The loop's drain, between two steps. Every queued entry becomes a real
     user turn in the log — inserted before the reply still in flight, so the
     log reads in the order it happened and still ends on the assistant — and
     is handed back for this request's messages. */
  drain() {
    if (!this.queue.length) return [];
    const taken = this.queue.splice(0);
    const reply = this.running && this.running.reply;
    const at = reply ? this.turns.indexOf(reply) : -1;
    const start = at < 0 ? this.turns.length : at;
    let i = start;
    for (const e of taken) {
      e.me = { role: 'user', text: e.text, images: e.images.length, shots: e.images.map(im => im.dataUrl) };
      this.turns.splice(i++, 0, e.me);
    }
    // A note is an index into turns, and these splices move every turn from
    // `start` on — a line recorded during this turn (it points at the reply)
    // otherwise painted above the steered bubble instead of above the reply.
    for (const n of this.notes) if (n.at >= start) n.at += taken.length;
    // Those pictures are in this turn's request from here on.
    this.turnImages.push(...taken.flatMap(e => e.images));
    this.persist();
    this.emit('queued', { drained: taken.length });
    return taken;
  },

  // Taking a queued message back before a step drains it. By identity, not
  // by index: a drain can land between the paint that drew the control and
  // the click on it, and an index would then pull the wrong message — or one
  // already on its way. Returns what it removed, so the composer can put the
  // text back with its pictures; nothing to remove is not an error, the drain
  // simply won.
  unqueue(entry) {
    const i = this.queue.indexOf(entry);
    if (i < 0) return null;
    this.queue.splice(i, 1);
    this.emit('queued', { unqueued: 1 });
    return entry;
  },

  // A queue no turn can take any more (reload_os ends the page). Loud: the
  // person is waiting for an answer that will never come.
  dropQueue(why) {
    const n = this.queue.splice(0).length;
    if (!n) return 0;
    this.line(`${n} queued message${n === 1 ? '' : 's'} dropped — ${why}; type ${n === 1 ? 'it' : 'them'} again`, true);
    this.emit('queued', { dropped: n });
    return n;
  },

  // A steer that landed after the model's last step has no step left to join,
  // so it becomes the next turn by itself, with no click. Anything queued
  // behind it steers that turn the way any message does.
  flushQueue() {
    if (this.running || this.starting || !this.queue.length) return;
    const next = this.queue.shift();
    this.emit('queued', { flushed: 1 });
    this.starting = true;
    this.turnImages = next.images.slice();
    this.turnGuarded(next.text, next.images);
  },

  async runTurn(text, images) {
    // A send before the log is read used to write this pair over the whole
    // history, then paint the history under it. The read is awaited before
    // anything is painted or written; a log that could not be read was
    // already reported, and is overwritten.
    await this.load();
    let live = false, failure = '';
    // What came before this turn. The turn itself used to be pushed first and
    // then sent again as the prompt, so every request carried the user's text
    // twice — harmless for text, but with an image it would put a
    // marker right before the actual image.
    const prior = this.history.slice();
    // The turn is recorded once its fate is known. History stays text: the
    // picture is sent once, and a marker keeps the turn small enough for six
    // of them to ride along with every request — but only a picture the model
    // actually saw gets one. A turn that never reached a model is remembered
    // as its text alone, and an image-only one leaves nothing to remember.
    // The pair goes to the log now, reply still blank: a turn that ends in
    // reload_os never reaches `remember`, and the boot after fills the blank
    // with the reload note.
    const me = { role: 'user', text, images: images.length, shots: images.map(i => i.dataUrl) };
    const reply = { role: 'assistant', text: '', cards: [] };
    this.turns.push(me, reply);
    this.running = { me, reply, status: 'thinking…' };
    this.starting = false;
    this.offer = null;
    this.persist();
    this.emit('turn', { me, reply });
    const onStatus = status => {
      if (!this.running || this.running.reply !== reply) return;
      this.running.status = String(status);
      this.emit('status', { text: this.running.status });
    };
    // What the loop took from the queue mid-turn, in the order it took it:
    // the entries are already user turns in the log, and history has to end
    // up reading first message, each correction, then the one reply.
    const steered = [];
    const steer = () => { const taken = this.drain(); steered.push(...taken); return taken; };
    const remember = (sent, said) => {
      me.images = sent ? images.length : 0;
      reply.text = said.slice(0, 1200);
      if (failure) reply.failure = failure;
      this.persist();
      // An image-only turn has no text to lead with; do not remember a bare newline.
      const users = [ChatLog.content(me), ...steered.map(s => ChatLog.content(s.me))].filter(Boolean);
      if (!users.length) return;
      for (const content of users) this.history.push({ role: 'user', content });
      this.history.push({ role: 'assistant', content: reply.text });
    };
    // A picture that did not go through returns to the chip row, so the next
    // try — "Add a key", or just pressing Send again — carries it. Before this
    // the chips were cleared before the request, and the retry sent text that
    // talked about a screenshot it no longer had.
    const giveBack = () => { this.pending.unshift(...images); this.emit('chips'); };
    // A steer that arrived too late for this turn's last step goes out as the
    // next one, at once and with no click.
    const finish = () => { this.running = null; this.turnImages = []; this.emit('done', { reply, failure }); this.flushQueue(); };

    // Both paths are the agent now. Signing in with ChatGPT proxies through
    // vibeos.sh; a pasted key talks to the provider from this page. Same
    // tools, same prompt, same loop.
    if (Gen.available && Gen.provider !== 'hosted' && (Gen.oauth || Gen.key) && Hosted.byoLocked) {
      const e = Hosted.refuseByo();
      failure = e.message;
      reply.hosted = e.hostedCode;
      Hosted.paywall(e.hostedCode);
      giveBack();
      this.failed(failure, remember);
      finish();
      return;
    }
    if (Gen.available && (Gen.oauth || Gen.key || Gen.provider === 'hosted')) {
      const vmAtStart = VM.state;
      if (Gen.provider === 'hosted') Hosted.turnStart();
      try {
        const result = Gen.oauth || Gen.provider === 'hosted'
          ? await Gen.generate(text, prior, onStatus, images, steer)
          : await Agent.runWithKey(text, prior, onStatus, images, steer);
        live = true;
        if (Gen.provider === 'hosted') Hosted.turnDone(undefined, vmAtStart);
        // reload_os ended the turn (the loop stopped there): the reply stays
        // blank in the log for the next boot to fill with the reload note.
        if (result.reloading) { finish(); return; }
        // What history remembers of the turn: the reply, else what was
        // built. A refused create_app built nothing, so a turn that only
        // refused is remembered as the refusal, never as the title alone.
        const built = result.created.filter(c => c.ok !== false).map(c => c.title).join(', ');
        const refused = result.created.filter(c => c.ok === false).map(c => `refused: ${c.title}: ${c.error}`).join('; ');
        const summary = result.text || built || refused || 'done';
        if (result.text) reply.said = result.text;
        remember(true, summary);
        for (const item of result.created) {
          if (item.ok === false) {
            this.card({ kind: 'refused', title: String(item.title), error: String(item.error) });
          } else if (item.kind === 'vm') {
            track('app_generated', { target: 'vm' });
            this.card({ kind: 'vm', title: item.title, file: item.file, installed: item.installed, src: item.source,
                        where: item.installed ? 'installed at /mnt/' + item.file : 'not installed — the VM was not running' });
          } else {
            track('app_generated', { target: 'browser' });
            const where = [item.saved && item.saved.vm && 'the VM', item.saved && item.saved.folder && Workspace.label].filter(Boolean).join(' and ');
            const headed = item.saved && item.saved.headerAdded && item.saved.headerAdded.length ? ' (header added)' : '';
            this.card({ kind: 'window', title: item.title, icon: item.icon, where: where ? 'saved to ' + where + headed : 'opened on the desktop' });
          }
        }
        // The loop fell out of its last step: say so rather than ending on
        // half a job with no explanation.
        if (result.capped) {
          this.line(`the agent stopped at its step budget: ${result.steps} of ${Agent.MAX_STEPS} tool steps used — `
            + (built ? 'created ' + built : 'nothing was created')
            + '; send another message to carry on with what is left');
        }
        finish();
      } catch (e) {
        if (this.leaving()) { finish(); return; }
        failure = e.message;
        // A hosted refusal (out of credits, paused) gets the way out painted
        // under it: Top up / Subscribe, or your own key or agent.
        if (e.hostedCode) { reply.hosted = e.hostedCode; Hosted.paywall(e.hostedCode, e.hostedSpendable); }
        if (Gen.provider === 'hosted') Hosted.turnDone(e.hostedCode || 'failed', vmAtStart);
        giveBack();
        this.failed(failure, remember, e);
        finish();
      }
      return;
    }

    // Chat.send refuses with nothing connected; a model that went away
    // between the send and here fails plainly, with the card to reconnect.
    if (!Gen.available) {
      giveBack();
      failure = 'no model connected';
      this.failed(failure, remember);
      finish();
      Connect.open('send');
      return;
    }

    let source;
    try {
      source = await Gen.generate(text, prior, undefined, images); live = true;
    } catch (e) {
      if (this.leaving()) { finish(); return; }
      failure = e.message;
      giveBack();
      this.failed(failure, remember, e);
      finish();
      return;
    }
    remember(live, source);
    await this.openFromSource(source, text);
    finish();
  },

  // A model reply that failed. It used to open a stock module — a Clock
  // for "build me a dashboard" — and say "fell back" under it, so a bad
  // model id or a dead key looked like a desktop that half-worked. Now the
  // turn is the provider's words as an error line, history remembers the
  // turn failed, nothing is created, and the chat offers the reset below.
  failed(failure, remember, err) {
    remember(false, 'the request failed: ' + failure);
    trackFailure(failure, err);
  },
  // What the chat offers under a failed turn. Reset model is for a model the
  // provider refused; an account out of credits and a request that got no
  // answer are not that, and offering it sent 406dba1e round a reset twice.
  failureBucket,
  BAD_KEY_LINE: 'This key was refused. Paste a new one, or connect another way.',
  // A refused key is no key: forget it, so the connect card (paste a key,
  // sign in, an agent) is what the chat shows next.
  useDifferentKey() {
    track('bad_key_replace_click', { provider: Gen.provider });
    Gen.saveKey('');
    Connect.open('bad_key');
    Connect.expand();
  },
  // A pasted key out of credits, signed out: the free credits are the way
  // on, but a pasted key wins over hosted AI, so the spent one is forgotten
  // first or the person would come back to the same wall (D2, 16.20).
  // The prompt is held and put back in the box on the way back, not sent.
  useFreeCredits(text) {
    Gen.saveKey('');
    Connect.keep(text);
    setTimeout(() => Connect.signUp('credits_failure'), 600);
  },
  // A signed-in person whose own key or ChatGPT login ran out, with vibeOS
  // credits left: switch this browser to them (both stay) and send again.
  get creditsInstead() { return Hosted.active && !Hosted.preferred && Hosted.credits > 0 && Gen.provider !== 'hosted'; },
  async useHostedCredits(text) {
    if (typeof text !== 'string') throw new Error('useHostedCredits: the prompt to resend must be a string');
    Hosted.prefer(true, 'credits_failure');
    if (Gen.provider !== 'hosted') throw new Error('asked for hosted AI, but the model is ' + (Gen.provider || 'none'));
    const out = this.send(text);
    if (out && out.started) await out.started;
  },
  CREDITS_LINE: 'The account behind this key is out of credits. Add credits on your provider\'s site, or connect another way.',
  LIMIT_LINE: 'Your ChatGPT plan has reached its usage limit. Wait for it to reset, or connect another way.',
  creditsLine(failure) { return PLAN_LIMIT.test(String(failure).toLowerCase()) ? this.LIMIT_LINE : this.CREDITS_LINE; },
  // reload_os (and Take the update) replace the page while the loop's next
  // model request is in flight, and the reload aborts it: "Failed to fetch"
  // landed in this catch 0.5-0.8 s later and was tracked as gen_failed_network
  // after every reload_os on prod. A page leaving on purpose has no failure to
  // report or record; the next boot fills the turn with the reload note.
  leaving() {
    return !!window.__vibeosIntentionalUnload;
  },

  // The model the next request goes out as when the override is cleared:
  // the Codex default for a ChatGPT login, the kernel's own line for a
  // pasted key (Gen.codexModel never applied there). Empty with no model.
  defaultModel() {
    if (!Gen.available || Gen.provider === 'hosted') return '';   // hosted runs one model: nothing to reset
    return Gen.provider === 'openai-codex' ? VibeOSOAuth.CODEX_MODEL : Gen.model;
  },
  // The button on a failed turn: clear Settings › Model (vibeos-codex-model)
  // through the setter, so Gen.model is the default, and send the same
  // prompt again — the pictures went back to the chip row when it failed.
  async resetModelAndRetry(text) {
    if (typeof text !== 'string') throw new Error('resetModelAndRetry: the prompt to resend must be a string');
    const to = this.defaultModel();
    if (!to) throw new Error('no model to reset to: none is connected');
    track('model_reset', { to });
    Gen.saveCodexModel('');
    if (Gen.model !== to) throw new Error('the model override was cleared but Gen.model is ' + Gen.model + ', not ' + to);
    this.line('model reset to ' + to);
    // send answers with what became of the text, not with the turn: wait for
    // the turn itself when there is one, so a caller that awaits this still
    // returns once the retry is done.
    const out = this.send(text);
    if (out && out.started) await out.started;
  },

  async openFromSource(source, text) {
    const target = parseTarget(source);
    const title = parseTitle(source) || text.slice(0, 30);
    track('app_generated', { target });

    if (target === 'vm') {
      const file = parseFile(source) || 'script.sh';
      let installed = false;
      if (VM.state === 'ready') {
        try { await VM.writeText(file, source); installed = true; } catch {}
      }
      this.card({ kind: 'vm', title, file, installed, src: source, where: installed ? 'installed at /mnt/' + file : 'not installed — the VM was not running' });
    } else {
      const saved = await Apps.save(title, source).catch(() => ({}));
      paintDock();
      const written = saved.source || source;
      const where = [saved.vm && 'the VM', saved.folder && Workspace.label].filter(Boolean).join(' and ');
      const headed = saved.headerAdded && saved.headerAdded.length ? ' (header added)' : '';
      launchApp({ title, source: written, requires: parseRequires(written) });
      this.card({ kind: 'window', title, src: written, where: where ? 'saved to ' + where + headed : 'not saved — no VM and no workspace' });
    }
  },
};
