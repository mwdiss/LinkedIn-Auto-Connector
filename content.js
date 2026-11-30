(() => {
  'use strict';
  if (window.__lscLoaded) return;
  window.__lscLoaded = true;

  // ───────────────────────── Config / safety limits ─────────────────────────
  const GROW_PATH = /^\/mynetwork\/grow\/?$/;
  const HARD_CAP = 55;                      // never exceeds this, whatever the popup says
  const MAX_RUNTIME_MS = 25 * 60 * 1000;    // absolute run-time ceiling
  const MAX_CONSEC_FAIL = 3;                // abort after N problems in a row
  const MAX_IDLE_SCROLLS = 5;               // end of list detection
  const SECTION_RE = /people you may know based on your recent activity/i;
  const PYMK_RE = /^people you may know/i;
  const LIMIT_RE = /invitation limit|reached (the )?weekly|weekly limit|limit for connection invitations|too many pending|invitation to .{1,80} was not sent|try again next week/i;
  const BLOCK_RE = /captcha|security verification|verify (that )?you['’]?re (a )?human|unusual activity|temporarily restricted|account (has been )?restricted/i;

  class Abort extends Error {
    constructor(msg, kind = 'error') { super(msg); this.kind = kind; }
  }

  let running = false;
  let stopRequested = false;
  let startedAt = 0;
  let lastPersist = 0;
  const state = { status: 'idle', sent: 0, unverified: 0, skipped: 0, scanned: 0, matched: 0, dryRun: false, log: [] };

  // ───────────────────────────── Generic helpers ─────────────────────────────
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const rand = (a, b) => a + Math.random() * (b - a);
  const txt = (el) => ((el && (el.innerText || el.textContent)) || '').replace(/\s+/g, ' ').trim();

  function up(el) {
    if (el.parentElement) return el.parentElement;
    const root = el.getRootNode && el.getRootNode();
    return root && root.host ? root.host : null;
  }

  // querySelectorAll that also pierces open shadow roots (LinkedIn uses some)
  function deepAll(root, sel) {
    const out = [];
    const walk = (node) => {
      node.querySelectorAll(sel).forEach((e) => out.push(e));
      node.querySelectorAll('*').forEach((e) => { if (e.shadowRoot) walk(e.shadowRoot); });
    };
    walk(root);
    return out;
  }

  function visible(el) {
    if (!el || !el.isConnected) return false;
    const r = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && cs.visibility !== 'hidden' && cs.display !== 'none';
  }

  function checkStop() {
    if (stopRequested) throw new Abort('Stopped by you.', 'stop');
    if (Date.now() - startedAt > MAX_RUNTIME_MS) throw new Abort('Maximum run time reached, stopping.');
    if (!GROW_PATH.test(location.pathname)) throw new Abort('The page navigated away from My Network > Grow, stopping.');
    if (/checkpoint|authwall|\/login|uas\/|challenge/i.test(location.href)) {
      throw new Abort('LinkedIn showed a login/security checkpoint. Stopping.');
    }
  }

  // Interruptible wait
  async function wait(ms) {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      checkStop();
      if (Date.now() - lastPersist > 5000) persist();
      await sleep(Math.min(250, Math.max(0, end - Date.now())));
    }
  }

  async function waitFor(fn, timeout = 10000, interval = 300) {
    const end = Date.now() + timeout;
    while (Date.now() < end) {
      const v = fn();
      if (v) return v;
      await wait(interval);
    }
    return null;
  }

  // ───────────────────────────── State / overlay UI ─────────────────────────────
  let overlay, ovStatus, ovCounts, ovLog;

  function persist() {
    lastPersist = Date.now();
    try { chrome.storage.local.set({ runState: { ...state, updated: Date.now() } }); } catch (e) { /* extension reloaded */ }
  }

  function render() {
    if (!overlay || !overlay.isConnected) return;
    ovStatus.textContent = state.status;
    ovCounts.textContent = state.dryRun
      ? `Matched ${state.matched} · Skipped ${state.skipped} · Scanned ${state.scanned}`
      : `Sent ${state.sent}${state.unverified ? ' (+' + state.unverified + ' unconfirmed)' : ''} · Skipped ${state.skipped} · Scanned ${state.scanned}`;
    ovLog.textContent = state.log.slice(-8).join('\n');
    ovLog.scrollTop = ovLog.scrollHeight;
  }

  function log(msg) {
    const t = new Date().toLocaleTimeString();
    state.log.push(`[${t}] ${msg}`);
    if (state.log.length > 40) state.log.shift();
    persist();
    render();
  }

  function ensureOverlay() {
    if (overlay && overlay.isConnected) return;
    overlay = document.createElement('div');
    overlay.style.cssText = 'position:fixed;right:16px;bottom:16px;z-index:2147483647;width:310px;background:#111;color:#eee;' +
      'font:12px/1.4 system-ui,Segoe UI,sans-serif;border:1px solid #444;border-radius:10px;padding:10px;box-shadow:0 6px 24px rgba(0,0,0,.5)';
    const title = document.createElement('div');
    title.style.cssText = 'font-weight:700;margin-bottom:4px';
    title.textContent = 'LinkedIn Smart Connector';
    ovStatus = document.createElement('div');
    ovStatus.style.cssText = 'font-weight:700;color:#7cc4ff';
    ovCounts = document.createElement('div');
    ovLog = document.createElement('div');
    ovLog.style.cssText = 'margin-top:6px;max-height:110px;overflow:auto;white-space:pre-wrap;font:11px/1.35 Consolas,monospace;color:#bbb';
    const row = document.createElement('div');
    row.style.cssText = 'display:flex;gap:6px;margin-top:8px';
    const stop = document.createElement('button');
    stop.textContent = 'Stop';
    stop.style.cssText = 'flex:1;padding:6px;border:0;border-radius:6px;background:#c0392b;color:#fff;font-weight:700;cursor:pointer';
    stop.addEventListener('click', () => { stopRequested = true; });
    const close = document.createElement('button');
    close.textContent = 'Close';
    close.style.cssText = 'flex:1;padding:6px;border:0;border-radius:6px;background:#3a3f47;color:#fff;cursor:pointer';
    close.addEventListener('click', () => { if (!running) overlay.remove(); });
    row.append(stop, close);
    overlay.append(title, ovStatus, ovCounts, ovLog, row);
    // keep clicks on our panel from reaching LinkedIn's "click outside closes modal" handlers
    ['mousedown', 'mouseup', 'pointerdown'].forEach((ev) => overlay.addEventListener(ev, (e) => e.stopPropagation()));
    document.body.appendChild(overlay);
  }

  // ───────────────────────────── Finding things on the page ─────────────────────────────
  function leafHeadings(root, re) {
    return deepAll(root, 'h1,h2,h3,h4,h5,span,p,div,strong').filter((el) => {
      const t = (el.textContent || '').trim();
      if (t.length === 0 || t.length > 150 || !re.test(t)) return false;
      return ![...el.children].some((c) => re.test((c.textContent || '').trim()));
    });
  }

  // "Show all" button belonging to the section heading
  function findShowAll() {
    const heads = leafHeadings(document, SECTION_RE);
    for (const head of heads) {
      let node = head;
      for (let i = 0; i < 8; i++) {
        node = up(node);
        if (!node) break;
        // stop climbing once we'd be swallowing other "People you may know…" sections
        if (leafHeadings(node, PYMK_RE).length > 1) break;
        const btns = deepAll(node, 'a,button,[role="button"]').filter((b) => /^show all$/i.test(txt(b)) && visible(b));
        if (btns.length) {
          const after = btns.find((b) => head.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
          return after || btns[0];
        }
      }
    }
    return null;
  }

  const DIALOG_SEL = 'dialog,[data-testid="dialog"],[role="dialog"],[role="alertdialog"],.artdeco-modal';

  // The "People you may know…" modal
  function getModal() {
    const ds = deepAll(document, DIALOG_SEL).filter((d) => visible(d) && SECTION_RE.test(d.textContent || ''));
    if (!ds.length) return null;
    ds.sort((a, b) => (a.textContent || '').length - (b.textContent || '').length);
    return ds[0];
  }

  // Any *other* dialog (add-a-note, email prompt, limit warning…)
  function getOverlayDialog(main) {
    return deepAll(document, DIALOG_SEL).find((d) =>
      d !== main && !d.contains(main) && !main.contains(d) && visible(d)) || null;
  }

  function scrollContainer(modal) {
    const els = [modal, ...deepAll(modal, '*')];
    let best = null;
    for (const el of els) {
      if (el.scrollHeight > el.clientHeight + 20) {
        const oy = getComputedStyle(el).overflowY;
        if (oy === 'auto' || oy === 'scroll') {
          if (!best || el.clientHeight > best.clientHeight) best = el;
        }
      }
    }
    return best || modal;
  }

  function isConnectBtn(b) {
    const t = txt(b);
    const al = b.getAttribute('aria-label') || '';
    return /^connect$/i.test(t) || /^invite .+ to connect$/i.test(al);
  }

  function connectButtons(root) {
    return deepAll(root, 'button,a,[role="button"]').filter((b) => isConnectBtn(b) && visible(b));
  }

  function profileKeyOf(node) {
    const a = deepAll(node, 'a[href*="/in/"]')[0];
    if (!a) return '';
    try { return new URL(a.href).pathname.replace(/\/$/, ''); } catch (e) { return a.getAttribute('href') || ''; }
  }

  function distinctProfiles(node) {
    return new Set(deepAll(node, 'a[href*="/in/"]').map((a) => (a.getAttribute('href') || '').split('?')[0])).size;
  }

  // Smallest ancestor of the button that contains just that one person
  function cardOf(btn, modal) {
    let node = btn;
    let last = btn;
    for (let i = 0; i < 10 && node && node !== modal; i++) {
      if (connectButtons(node).length > 1 || distinctProfiles(node) > 1) break;
      last = node;
      node = up(node);
    }
    return last;
  }

  function parseCard(card) {
    const lines = (card.innerText || '').split('\n').map((s) => s.trim()).filter(Boolean);
    const stop = lines.findIndex((l, i) => i > 0 && /mutual connection|is a mutual|followers?$|^connect$|^pending$|^follow$/i.test(l));
    const body = stop === -1 ? lines : lines.slice(0, stop);
    const name = body[0] || '';
    const headline = body.slice(1).join(' ');
    return { name, headline, key: profileKeyOf(card) || `${name}|${headline}` };
  }

  function collectCards(modal) {
    return connectButtons(modal).map((btn) => {
      const card = cardOf(btn, modal);
      return { btn, card, ...parseCard(card) };
    });
  }

  // ───────────────────────────── Matching ─────────────────────────────
  const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+');
  function buildMatchers(include, exclude) {
    return {
      inc: include.map((k) => new RegExp(`(?<![\\p{L}\\p{N}])${esc(k)}(?![\\p{L}\\p{N}])`, 'iu')),
      exc: exclude.map((k) => new RegExp(`(?<![\\p{L}\\p{N}])${esc(k)}`, 'iu')),
    };
  }
  function decide(c, M) {
    if (!c.headline) return { ok: false, why: 'no headline' };
    if (M.exc.some((r) => r.test(c.headline))) return { ok: false, why: 'excluded' };
    return M.inc.some((r) => r.test(c.headline)) ? { ok: true } : { ok: false, why: 'no match' };
  }

  // ───────────────────────────── Blockers (limits, captcha…) ─────────────────────────────
  function guardBlockers() {
    const nodes = deepAll(document,
      'dialog,[role="dialog"],[role="alertdialog"],[role="alert"],[role="status"],[aria-live],.artdeco-toast-item,.artdeco-modal,[class*="toast" i],[id*="toast" i]');
    for (const n of nodes) {
      if (overlay && overlay.contains(n)) continue; // never read our own log panel
      if (!visible(n)) continue;
      const t = txt(n);
      if (t.length > 600) continue; // ignore big containers; toasts are short
      if (LIMIT_RE.test(t)) throw new Abort(`LinkedIn says: "${t.slice(0, 160)}" Stopping.`);
      if (BLOCK_RE.test(t)) throw new Abort('LinkedIn is showing a security/verification notice. Stopping.');
    }
  }

  function findBtn(root, re) {
    return deepAll(root, 'button,[role="button"],a').find((b) => re.test(txt(b)) && visible(b));
  }

  async function closeDialog(dlg, main) {
    const x = deepAll(dlg, 'button').find((b) =>
      /dismiss|close/i.test(b.getAttribute('aria-label') || '') || /^(cancel|dismiss|close|not now)$/i.test(txt(b)));
    if (x) x.click();
    else document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 27, bubbles: true }));
    await wait(700);
    if (getOverlayDialog(main)) throw new Abort("Couldn't dismiss an unexpected pop-up. Stopping for safety.");
  }

  // ───────────────────────────── Opening the list ─────────────────────────────
  async function openList() {
    let modal = getModal();
    if (modal) { log('The list is already open.'); return modal; }

    log('Looking for "People you may know based on your recent activity"…');
    let scrolls = 0;
    const btn = await waitFor(() => {
      const b = findShowAll();
      if (b) return b;
      if (scrolls++ < 14) window.scrollBy({ top: 500, behavior: 'smooth' }); // section may be lazy-loaded
      return null;
    }, 25000, 1200);
    if (!btn) {
      throw new Abort('Could not find the "Show all" button for that section. Make sure the page finished loading, LinkedIn is in English, and the section is visible.');
    }
    btn.scrollIntoView({ block: 'center' });
    await wait(rand(600, 1200));
    log('Clicking "Show all"…');
    btn.click();

    modal = await waitFor(getModal, 12000);
    if (!modal) throw new Abort('Clicked "Show all" but the list did not open.');
    await wait(rand(1500, 2200)); // let cards render
    return modal;
  }

  async function scrollList(modal) {
    const sc = scrollContainer(modal);
    sc.scrollTo({ top: sc.scrollHeight, behavior: 'smooth' });
  }

  // ───────────────────────────── Connecting ─────────────────────────────
  function isDone(c) {
    if (!c.btn.isConnected) return true;           // button replaced/removed
    if (!isConnectBtn(c.btn)) return true;         // now says Pending, etc.
    return /\bpending\b/i.test(txt(c.card));
  }

  async function connectOne(c, modal) {
    c.btn.scrollIntoView({ block: 'center' });
    await wait(rand(700, 1500));
    if (!c.btn.isConnected) return 'gone';
    if (c.btn.disabled || c.btn.getAttribute('aria-disabled') === 'true') return 'disabled';

    guardBlockers();
    c.btn.click();

    for (let i = 0; i < 9; i++) {
      await wait(700);
      guardBlockers();
      const dlg = getOverlayDialog(modal);
      if (dlg) {
        const t = txt(dlg);
        if (LIMIT_RE.test(t)) throw new Abort('LinkedIn says you hit the invitation limit. Stopping.');
        if (deepAll(dlg, 'input[type="email"],input[name*="email" i],input[id*="email" i]').length || /enter (their|this member'?s?) email/i.test(t)) {
          await closeDialog(dlg, modal);
          return 'needs-email';
        }
        const send = findBtn(dlg, /^(send without a note|send now|send invitation|send)$/i);
        if (send) { send.click(); await wait(1000); continue; }
        await closeDialog(dlg, modal);
        return 'unknown-dialog';
      }
      if (isDone(c)) return 'sent';
    }
    return isDone(c) ? 'sent' : 'unverified';
  }

  async function recordSent() {
    try {
      const { sentLog = [] } = await chrome.storage.local.get('sentLog');
      const cut = Date.now() - 7 * 864e5;
      const next = sentLog.filter((t) => t > cut);
      next.push(Date.now());
      await chrome.storage.local.set({ sentLog: next });
    } catch (e) { /* ignore */ }
  }

  async function countRecent(ms) {
    try {
      const { sentLog = [] } = await chrome.storage.local.get('sentLog');
      return sentLog.filter((t) => Date.now() - t < ms).length;
    } catch (e) { return 0; }
  }

  function highlight(card) {
    card.scrollIntoView({ block: 'center' });
    card.style.outline = '2px solid #f5a623';
    card.style.outlineOffset = '-2px';
  }

  // ───────────────────────────── Main run ─────────────────────────────
  async function run(cfg) {
    if (running) return;
    running = true;
    stopRequested = false;
    startedAt = Date.now();
    Object.assign(state, { status: 'running', sent: 0, unverified: 0, skipped: 0, scanned: 0, matched: 0, dryRun: !!cfg.dryRun, log: [] });
    ensureOverlay();
    render();
    persist();

    const done = () => (cfg.dryRun ? state.matched : state.sent + state.unverified);

    try {
      if (!GROW_PATH.test(location.pathname)) throw new Abort('Open https://www.linkedin.com/mynetwork/grow/ first.');
      const clean = (s) => String(s || '').split(/[,\n]/).map((x) => x.trim()).filter(Boolean);
      const include = clean(cfg.keywords);
      const exclude = clean(cfg.exclude);
      if (!include.length) throw new Abort('Enter at least one keyword.');
      if (include.some((k) => k.length < 2)) throw new Abort('Keywords must be at least 2 characters.');
      const limit = Math.max(1, Math.min(HARD_CAP, parseInt(cfg.limit, 10) || HARD_CAP));

      if (!cfg.dryRun) {
        const recent = await countRecent(864e5);
        if (recent >= HARD_CAP && !confirm(`You already sent ${recent} requests with this extension in the last 24h. Continue anyway?`)) {
          throw new Abort('Cancelled.', 'stop');
        }
      }

      log(`${cfg.dryRun ? 'PREVIEW' : 'LIVE'} · keywords: ${include.join(', ')} · limit ${limit}`);
      const M = buildMatchers(include, exclude);
      let modal = await openList();

      const seen = new Set();
      let idle = 0, consecFail = 0, sinceCool = 0;
      let coolAt = Math.round(rand(8, 12));

      while (done() < limit) {
        checkStop();
        guardBlockers();
        modal = getModal();
        if (!modal) throw new Abort('The list was closed unexpectedly.');

        const cards = collectCards(modal);
        let target = null;
        for (const c of cards) {
          if (seen.has(c.key)) continue;
          seen.add(c.key);
          state.scanned++;
          const d = decide(c, M);
          if (d.ok) { target = c; break; }
          state.skipped++;
          if (d.why === 'excluded') log(`Skip (excluded): ${c.name} — ${c.headline}`);
        }

        if (!target) {
          await scrollList(modal);
          await wait(rand(1600, 2600));
          const m2 = getModal() || modal;
          const fresh = collectCards(m2).filter((c) => !seen.has(c.key)).length;
          if (fresh === 0) {
            if (++idle >= MAX_IDLE_SCROLLS) { log('Reached the end of the list.'); break; }
          } else idle = 0;
          continue;
        }

        idle = 0;
        state.matched++;
        log(`Match: ${target.name} — ${target.headline}`);

        if (cfg.dryRun) { highlight(target.card); await wait(rand(300, 600)); continue; }

        const res = await connectOne(target, modal);
        if (res === 'sent') {
          state.sent++; consecFail = 0; await recordSent();
          log(`✔ Connected (${done()}/${limit}): ${target.name}`);
        } else if (res === 'unverified') {
          state.unverified++; consecFail++; await recordSent();
          log(`? Clicked but could not confirm: ${target.name} (counted toward the limit)`);
        } else if (res === 'needs-email') {
          state.skipped++; log(`Skip (asks for their email): ${target.name}`);
        } else if (res === 'unknown-dialog') {
          state.skipped++; consecFail++; log(`Skip (unexpected pop-up closed): ${target.name}`);
        } else {
          state.skipped++; log(`Skip (${res}): ${target.name}`);
        }

        if (consecFail >= MAX_CONSEC_FAIL) throw new Abort(`${MAX_CONSEC_FAIL} problems in a row, stopping for safety.`);
        if (done() >= limit) break;

        // human-like pacing
        if (++sinceCool >= coolAt) {
          const s = Math.round(rand(15, 30));
          log(`Cool-down ${s}s…`);
          await wait(s * 1000);
          sinceCool = 0; coolAt = Math.round(rand(8, 12));
        }
        await wait(rand(4000, 9000));
      }

      state.status = 'done';
      log(cfg.dryRun
        ? `Preview finished: ${state.matched} match(es) highlighted.`
        : `Finished: ${state.sent} sent${state.unverified ? `, ${state.unverified} unconfirmed` : ''}, ${state.skipped} skipped.`);
    } catch (e) {
      if (e instanceof Abort) {
        state.status = e.kind === 'stop' ? 'stopped' : 'error';
        log(e.message);
      } else {
        state.status = 'error';
        console.error('[LinkedIn Smart Connector]', e);
        log(`Unexpected error: ${e && e.message ? e.message : e}`);
      }
    } finally {
      running = false;
      persist();
      render();
    }
  }

  // ───────────────────────────── Messaging ─────────────────────────────
  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg && msg.type === 'START') {
      if (running) sendResponse({ ok: false, error: 'Already running on this page.' });
      else { run(msg.cfg || {}); sendResponse({ ok: true }); }
    } else if (msg && msg.type === 'STOP') {
      stopRequested = true;
      sendResponse({ ok: true });
    }
    return false;
  });

  // Run requested from the popup while the tab was elsewhere
  try {
    chrome.storage.local.get('pendingRun').then(({ pendingRun }) => {
      if (!pendingRun) return;
      chrome.storage.local.remove('pendingRun');
      if (Date.now() - pendingRun.ts < 120000 && GROW_PATH.test(location.pathname)) {
        setTimeout(() => run(pendingRun.cfg), 4000);
      }
    });
  } catch (e) { /* ignore */ }
})();
