const $ = (id) => document.getElementById(id);
const GROW_URL = 'https://www.linkedin.com/mynetwork/grow/';
const GROW_RE = /^https:\/\/www\.linkedin\.com\/mynetwork\/grow\/?([?#].*)?$/;
const HARD_CAP = 55;
const DEFAULTS = { keywords: 'CEO, Head of, Chief', exclude: 'Former, Ex-', limit: 55, dryRun: false };

function readForm() {
  const list = (s) => s.split(/[,\n]/).map((x) => x.trim()).filter(Boolean);
  return {
    keywords: list($('keywords').value).join(', '),
    exclude: list($('exclude').value).join(', '),
    limit: Math.max(1, Math.min(HARD_CAP, parseInt($('limit').value, 10) || HARD_CAP)),
    dryRun: $('dry').checked,
  };
}

function validate(cfg) {
  const kws = cfg.keywords.split(',').map((x) => x.trim()).filter(Boolean);
  if (!kws.length) return 'Enter at least one keyword.';
  if (kws.some((k) => k.length < 2)) return 'Each keyword must be at least 2 characters.';
  return '';
}

function showMsg(t) { $('msg').textContent = t || ''; }

function renderState(s, sentLog) {
  if (s) {
    const stale = s.status === 'running' && Date.now() - (s.updated || 0) > 90000;
    $('status').textContent = stale ? 'stale (reload the tab)' : s.status;
    const sent = s.dryRun ? `Matched ${s.matched || 0}` : `Sent ${s.sent || 0}${s.unverified ? ' (+' + s.unverified + ' unconfirmed)' : ''}`;
    $('counts').textContent = `${sent} · Skipped ${s.skipped || 0} · Scanned ${s.scanned || 0}`;
    $('log').textContent = (s.log || []).join('\n');
    $('log').scrollTop = $('log').scrollHeight;
    $('start').disabled = s.status === 'running' && !stale;
  }
  if (sentLog) {
    const now = Date.now();
    const d1 = sentLog.filter((t) => now - t < 864e5).length;
    const d7 = sentLog.filter((t) => now - t < 6048e5).length;
    $('recent').textContent = `Sent via this extension: ${d1} in 24h · ${d7} in 7 days`;
  }
}

async function init() {
  const { settings, runState, sentLog } = await chrome.storage.local.get(['settings', 'runState', 'sentLog']);
  const s = { ...DEFAULTS, ...(settings || {}) };
  $('keywords').value = s.keywords;
  $('exclude').value = s.exclude;
  $('limit').value = Math.min(HARD_CAP, s.limit);
  $('dry').checked = !!s.dryRun;
  renderState(runState, sentLog || []);
}

chrome.storage.onChanged.addListener((ch) => {
  if (ch.runState || ch.sentLog) {
    chrome.storage.local.get(['runState', 'sentLog']).then((v) => renderState(v.runState, v.sentLog || []));
  }
});

$('start').addEventListener('click', async () => {
  showMsg('');
  const cfg = readForm();
  const err = validate(cfg);
  if (err) return showMsg(err);
  await chrome.storage.local.set({ settings: cfg });

  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab || !tab.url || !GROW_RE.test(tab.url)) {
    // Not on the page: open it; the content script picks up the pending run (valid for 2 minutes).
    await chrome.storage.local.set({ pendingRun: { ts: Date.now(), cfg } });
    await chrome.tabs.create({ url: GROW_URL });
    showMsg('Opening LinkedIn My Network. It will start automatically once the page loads.');
    return;
  }
  try {
    const r = await chrome.tabs.sendMessage(tab.id, { type: 'START', cfg });
    if (!r || !r.ok) showMsg((r && r.error) || 'Could not start.');
  } catch (e) {
    showMsg('Could not reach the page. Refresh the LinkedIn tab (F5) and try again.');
  }
});

$('stop').addEventListener('click', async () => {
  await chrome.storage.local.remove('pendingRun');
  const tabs = await chrome.tabs.query({ url: 'https://www.linkedin.com/*' });
  for (const t of tabs) {
    try { await chrome.tabs.sendMessage(t.id, { type: 'STOP' }); } catch (e) { /* tab has no script */ }
  }
  showMsg('Stop requested.');
});

init();
