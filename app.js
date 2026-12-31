'use strict';
const L = Logic;
const { money, sum, parseDate } = L;
const $ = id => document.getElementById(id);

/* ============================== state ============================== */
let allRows = [];          // see Logic.parseCSV
let byId = new Map();      // id -> row
let unreadable = 0;        // CSV lines that couldn't be read
let pctMap = {};           // id -> pct set by hand
let selected = new Set();  // ids
let closed = [];           // sent/skipped requests, frozen: {id, key, sig, label, rowIds, cents, note, status}
let closedIds = new Set(); // row ids inside `closed`
let edits = {};            // group key -> {sig, note, cents}: hand edits, valid while the group is unchanged
let pending = [];          // {id, key, sig, label, rowIds, cents, note, status: 'pending'}
let leftover = 0;          // credit no request could absorb
let rules = [];
let currentStep = 1;

const LS = {
  theme: 'hyom.themeChoice', user: 'hyom.venmoUser', pct: 'hyom.defaultPct',
  group: 'hyom.groupMode', rules: 'hyom.rules', session: 'hyom.session', closed: 'hyom.closed'
};
function load(key) { try { return localStorage.getItem(key); } catch (e) { return null; } }
function store(key, val) { try { localStorage.setItem(key, val); } catch (e) {} }
function loadJSON(key) { try { return JSON.parse(load(key)); } catch (e) { return null; } }

/* Phones often reload the page after a trip to Venmo, so everything is kept on this device. */
function save() {
  store(LS.closed, JSON.stringify(closed));
  store(LS.session, JSON.stringify({
    rows: allRows, unreadable, pctMap, edits, step: currentStep, from: $('date-from').value, to: $('date-to').value
  }));
}

/* ============================== theme ============================== */
const lightQuery = window.matchMedia('(prefers-color-scheme: light)');
function applyTheme() {
  const t = load(LS.theme) || (lightQuery.matches ? 'light' : 'dark');
  document.documentElement.setAttribute('data-theme', t);
  document.querySelector('meta[name="theme-color"]').setAttribute('content', t === 'light' ? '#f4f5ef' : '#0f0f0f');
  $('theme-btn').textContent = t === 'light' ? '☀' : '☾';
  $('theme-btn').title = t === 'light' ? 'Switch to dark' : 'Switch to light';
}
$('theme-btn').addEventListener('click', () => {
  store(LS.theme, document.documentElement.getAttribute('data-theme') === 'light' ? 'dark' : 'light');
  applyTheme();
});
lightQuery.addEventListener('change', applyTheme);

/* ============================== helpers ============================== */
function esc(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
const getPct = r => L.pctFor(r, { pctMap, byId, rules, defaultPct: L.clampPct($('default-pct').value, L.FALLBACK_PCT) });
const share = r => L.shareOf(r.cents, getPct(r));
const isOpen = r => !closedIds.has(r.id);
const toInputDate = s => { const [m, d, y] = s.split('/'); return y + '-' + m.padStart(2, '0') + '-' + d.padStart(2, '0'); };
const fromInputDate = s => { const [y, m, d] = s.split('-'); return new Date(+y, +m - 1, +d); };
function copyText(btn, text) {
  const label = btn.dataset.label || (btn.dataset.label = btn.textContent);
  const show = msg => { btn.textContent = msg; setTimeout(() => { btn.textContent = label; }, 1200); };
  if (!navigator.clipboard) { show('Copy failed'); return; }
  navigator.clipboard.writeText(text).then(() => show('Copied ✓'), () => show('Copy failed'));
}
function setRows(rows) { allRows = rows; byId = new Map(rows.map(r => [r.id, r])); }
function setClosed(list) { closed = list; closedIds = new Set(list.flatMap(c => c.rowIds)); }

/* ============================== steps ============================== */
function goStep(n) {
  if (n !== currentStep) window.scrollTo(0, 0);
  currentStep = n;
  [1, 2, 3].forEach(i => $('pane-' + i).classList.toggle('on', i === n));
  document.querySelectorAll('.step').forEach(el => {
    const s = +el.dataset.step;
    el.classList.toggle('active', s === n);
    el.classList.toggle('done', s < n && allRows.length > 0);
    el.disabled = !(s === 1 || allRows.length > 0);
    if (s === n) el.setAttribute('aria-current', 'step'); else el.removeAttribute('aria-current');
  });
  if (n === 2) renderTable();
  if (n === 3) { $('popup-hint').textContent = ''; buildRequests(); }
  save();
}
$('stepper').addEventListener('click', e => {
  const el = e.target.closest('.step');
  if (el) goStep(+el.dataset.step);
});
/* role="button" elements that aren't real buttons still need Enter and Space */
document.addEventListener('keydown', e => {
  if ((e.key === 'Enter' || e.key === ' ') && e.target.matches('[role="button"]')) { e.preventDefault(); e.target.click(); }
});

/* ============================== step 2: review ============================== */
/* The date range decides what gets requested. Search only narrows what's on screen. */
function rowsInRange() {
  const from = $('date-from').value && fromInputDate($('date-from').value);
  const to = $('date-to').value && fromInputDate($('date-to').value);
  return allRows.filter(r => { const d = parseDate(r.date); return !(from && d < from) && !(to && d > to); });
}
function visibleRows() {
  const q = $('search').value.trim().toLowerCase();
  return rowsInRange().filter(r => !q || r.desc.toLowerCase().includes(q) || r.cat.toLowerCase().includes(q));
}
const selectedVisible = () => visibleRows().filter(r => selected.has(r.id) && isOpen(r));

function rowHTML(r) {
  const id = esc(r.id), pct = getPct(r), lock = isOpen(r) ? '' : ' disabled', name = esc(r.desc);
  const c = closed.find(x => x.rowIds.includes(r.id));
  const pills = (r.cents < 0 ? '<span class="pill credit">' + (r.isReturn ? 'refund' : 'credit') + '</span>' : '') +
    (c ? '<span class="pill">' + c.status + '</span>' : '') + '<span class="pill excl">excl</span>';
  return '<tr class="item' + (lock ? ' locked' : '') + '" data-id="' + id + '">' +
    '<td class="chk"><input type="checkbox" aria-label="Select ' + name + '"' + lock + '></td>' +
    '<td class="date">' + esc(r.date) + '</td>' +
    '<td class="desc" title="' + name + '">' + name + pills + '</td>' +
    '<td class="cat"><span role="button" tabindex="0" data-cat="' + esc(r.cat) + '" title="Select all in this category">' + esc(r.cat) + '</span></td>' +
    '<td class="amount">' + money(r.cents) + '</td>' +
    '<td class="pct-cell"><div class="pct-wrap">' +
      '<input class="pct-slider" type="range" min="0" max="100" step="5" value="' + pct + '" aria-label="Her % of ' + name + '"' + lock + '>' +
      '<input class="pct-num" type="number" min="0" max="100" value="' + pct + '" aria-label="Her % of ' + name + '"' + lock + '>' +
    '</div><div class="qset">' +
      [0, 45, 50, 100].map(v => '<button class="qbtn" data-val="' + v + '"' + lock + '>' + v + '%</button>').join('') +
    '</div></td>' +
    '<td class="wife-share"></td></tr>';
}
function renderTable() {
  const byDate = new Map(), rows = visibleRows();
  rows.forEach(r => { if (!byDate.has(r.date)) byDate.set(r.date, []); byDate.get(r.date).push(r); });
  $('tbody').innerHTML = [...byDate.keys()].sort((a, b) => parseDate(b) - parseDate(a)).map(date =>
    '<tr class="day-group" data-date="' + esc(date) + '"><td></td>' +
    '<td class="day-label" colspan="2"><span role="button" tabindex="0" title="Select this day">' + esc(date) + '</span></td><td></td>' +
    '<td class="day-total">' + money(sum(byDate.get(date), r => r.cents)) + '</td><td></td><td class="day-wife"></td></tr>' +
    byDate.get(date).map(rowHTML).join('')
  ).join('');
  $('table-scroll').style.display = rows.length ? '' : 'none';
  $('empty-state').style.display = rows.length ? 'none' : 'flex';
  syncTable();
}
/* Refresh values without rebuilding the rows, so sliders and buttons keep focus. */
function syncTable() {
  const rows = visibleRows(), dayTotals = {};
  rows.forEach(r => { dayTotals[r.date] = (dayTotals[r.date] || 0) + share(r); });
  document.querySelectorAll('#tbody tr.day-group').forEach(tr => {
    tr.querySelector('.day-wife').textContent = money(dayTotals[tr.dataset.date] || 0);
  });
  document.querySelectorAll('#tbody tr.item').forEach(tr => {
    const r = byId.get(tr.dataset.id), pct = getPct(r), sel = selected.has(r.id) && isOpen(r);
    tr.classList.toggle('zero', pct === 0);
    tr.classList.toggle('sel', sel);
    tr.querySelector('.chk input').checked = sel;
    tr.querySelector('.pct-num').value = pct;
    const slider = tr.querySelector('.pct-slider');
    if (slider !== document.activeElement || Math.abs(slider.value - pct) >= 5) slider.value = pct;
    tr.querySelector('.wife-share').textContent = pct === 0 ? '—' : money(share(r));
  });

  const range = rowsInRange(), total = sum(range, r => r.cents), hers = sum(range, share);
  $('s-total').textContent = money(total);
  $('s-wife').textContent = money(hers);
  $('s-you').textContent = money(total - hers);
  $('s-count').textContent = range.length;

  const open = rows.filter(isOpen), hidden = [...selected].filter(id => isOpen(byId.get(id))).length - selectedVisible().length;
  $('check-all').checked = open.length > 0 && open.every(r => selected.has(r.id));
  $('bulk-bar').classList.toggle('on', selected.size > 0);
  $('bulk-count').textContent = selectedVisible().length + ' selected' + (hidden ? ' (+' + hidden + ' hidden, not changed)' : '');

  const unshared = range.filter(r => r.cents < 0 && isOpen(r) && !r.matchId && getPct(r) === 0);
  $('notice').textContent = [
    unshared.length ? 'Not shared with her: ' + unshared.map(r => L.cleanDesc(r.desc) + ' ' + money(-r.cents)).join(', ') + '. Set a % on a credit to take it off what she owes.' : '',
    unreadable ? unreadable + ' line' + (unreadable === 1 ? '' : 's') + ' in the CSV couldn’t be read and ' + (unreadable === 1 ? 'was' : 'were') + ' left out.' : ''
  ].filter(Boolean).join(' ');
}
function setSelection(rows, on) {
  rows.filter(isOpen).forEach(r => on ? selected.add(r.id) : selected.delete(r.id));
  syncTable();
}
function toggleSelection(rows) {
  const open = rows.filter(isOpen);
  setSelection(open, !open.every(r => selected.has(r.id)));
}
function setPcts(rows, v) {
  rows.filter(isOpen).forEach(r => { pctMap[r.id] = v; });
  syncTable();
}
/* Changing one selected row changes every selected row on screen. */
const targets = row => selected.has(row.id) ? selectedVisible() : [row];
const rowFor = el => { const tr = el.closest('tr.item'); return tr && byId.get(tr.dataset.id); };

$('tbody').addEventListener('input', e => {
  if (e.target.classList.contains('pct-slider')) { const r = rowFor(e.target); setPcts(targets(r), +e.target.value); }
});
$('tbody').addEventListener('change', e => {
  const r = rowFor(e.target);
  if (!r) return;
  if (e.target.type === 'checkbox') setSelection([r], e.target.checked);
  else if (e.target.classList.contains('pct-num')) setPcts(targets(r), L.clampPct(e.target.value, getPct(r)));
  save();
});
$('tbody').addEventListener('click', e => {
  const q = e.target.closest('.qbtn'), day = e.target.closest('.day-label [role="button"]'), cat = e.target.closest('[data-cat]');
  if (q) { setPcts(targets(rowFor(q)), +q.dataset.val); save(); }
  else if (day) { const date = day.closest('tr').dataset.date; toggleSelection(visibleRows().filter(r => r.date === date)); }
  else if (cat) toggleSelection(visibleRows().filter(r => r.cat === cat.dataset.cat));
});

function applyBulk(v) { setPcts(selectedVisible(), v); save(); }
$('check-all').addEventListener('change', e => setSelection(visibleRows(), e.target.checked));
$('bulk-clear').addEventListener('click', () => { selected.clear(); syncTable(); });
$('bulk-apply').addEventListener('click', () => {
  const v = L.clampPct($('bulk-pct').value, null);
  if (v !== null) { $('bulk-pct').value = v; applyBulk(v); }
});
$('bulk-bar').addEventListener('click', e => {
  const b = e.target.closest('[data-bulk]');
  if (b) applyBulk(+b.dataset.bulk);
});
['date-from', 'date-to'].forEach(id => $(id).addEventListener('change', () => { renderTable(); save(); }));
$('search').addEventListener('input', renderTable);
$('default-pct').addEventListener('change', () => {
  const v = L.clampPct($('default-pct').value, L.FALLBACK_PCT);
  $('default-pct').value = v;
  store(LS.pct, v);
  syncTable();
});
$('reset-btn').addEventListener('click', () => {
  if (Object.keys(pctMap).length && !confirm('Undo every % you set by hand?')) return;
  pctMap = {}; syncTable(); save();
});
$('to-send-btn').addEventListener('click', () => goStep(3));

function applyRules() {
  const parsed = L.parseRules($('rules').value);
  rules = parsed.rules;
  $('rules-msg').textContent = parsed.bad.length ? 'Ignored (use “merchant = 0–100”): ' + parsed.bad.join('; ') : '';
}
$('rules').addEventListener('input', () => { applyRules(); store(LS.rules, $('rules').value); syncTable(); });

/* ============================== step 3: requests ============================== */
function buildRequests() {
  const mode = $('group-mode').value;
  const res = L.groupRows(rowsInRange().filter(isOpen), mode, getPct);
  leftover = res.leftover;
  pending = res.groups.map(g => {
    const sig = g.rows.map(r => r.id + '@' + getPct(r)).join('\n');
    const e = edits[g.key] && edits[g.key].sig === sig ? edits[g.key] : null;
    return {
      id: g.key, key: g.key, sig, label: g.label, rowIds: g.rows.map(r => r.id), status: 'pending',
      cents: e ? e.cents : g.cents, note: e ? e.note : L.buildNote(g.label, g.rows, mode, getPct)
    };
  });
  renderQueue();
}
/* Sent requests from earlier CSVs only show up if this CSV has the same charges. */
const closedHere = () => closed.filter(c => c.rowIds.some(id => byId.has(id)));
const findRequest = id => pending.find(r => r.id === id) || closed.find(r => r.id === id);

function venmoURL(req) {
  const user = $('venmo-user').value.trim().replace(/^@/, '');
  return 'https://venmo.com/' + encodeURIComponent(user) +
    '?txn=charge&amount=' + (req.cents / 100).toFixed(2) + '&note=' + encodeURIComponent(req.note);
}
function cardHTML(r, i) {
  const id = esc(r.id), n = r.rowIds.length, lock = r.status === 'pending' ? '' : ' readonly', label = esc(r.label);
  return '<div class="req ' + r.status + (i === 0 && !lock ? ' next' : '') + '" data-id="' + id + '">' +
    '<div class="req-top">' +
      '<span class="req-title">' + label + '</span>' +
      '<span class="req-meta">' + n + ' item' + (n === 1 ? '' : 's') + '</span>' +
      '<span class="badge ' + r.status + '">' + r.status + '</span>' +
      '<span class="req-amt"><span>$</span><input type="number" step="0.01" min="0" class="req-amt-in" aria-label="Amount for ' + label + '" value="' + (r.cents / 100).toFixed(2) + '"' + lock + '></span>' +
    '</div>' +
    '<textarea class="req-note" aria-label="Note for ' + label + '" rows="' + Math.min(12, r.note.split('\n').length) + '"' + lock + '>' + esc(r.note) + '</textarea>' +
    '<div class="req-actions">' +
      '<button class="venmo-btn" data-act="open"><span class="v">V</span> ' + (r.status === 'sent' ? 'Open again' : 'Open in Venmo') + '</button>' +
      '<button class="rst-btn" data-act="copy">Copy note</button>' +
      (lock ? '<button class="rst-btn" data-act="undo">Undo</button>'
        : '<button class="rst-btn" data-act="sent">Mark sent</button><button class="rst-btn" data-act="skipped">Skip</button>') +
      '<span class="note-warn"' + (L.hasLink(r.note) ? '' : ' hidden') + '>⚠ looks like a link — Venmo will reject it</span>' +
      '<span class="note-len' + (r.note.length > L.NOTE_MAX ? ' over' : '') + '">' + r.note.length + '/' + L.NOTE_MAX + '</span>' +
    '</div></div>';
}
function renderQueue() {
  const done = closedHere();
  const empty = leftover < 0 ? 'Nothing to request — her share of the credits is ' + money(-leftover) + ' more than she owes.'
    : done.length ? 'All done — nothing left to send.' : 'Nothing to request — every charge in range is set to 0%.';
  $('queue').innerHTML = (pending.length ? '' : '<div class="hint" style="padding:12px">' + empty + '</div>') +
    pending.concat(done.slice().reverse()).map(cardHTML).join('');
  updateQueueStats();
}
function updateQueueStats() {
  const done = closedHere(), sent = done.filter(r => r.status === 'sent'), count = pending.length + done.length;
  $('q-count').textContent = count;
  $('q-sent').textContent = sent.length + '/' + count;
  $('q-amt').textContent = money(sum(sent, r => r.cents));
  $('q-left').textContent = money(sum(pending, r => r.cents));
  $('q-bar').style.width = (count ? sent.length / count * 100 : 0) + '%';
  $('open-next').disabled = $('open-all').disabled = !pending.length;
  $('reset-status').disabled = !done.length;
}
function closeRequest(r, status) {
  if (r.status !== 'pending') return;
  // Freeze the request and its charges, so no regrouping or later edit can ask for them again.
  setClosed(closed.concat(Object.assign({}, r, { id: 'x' + Date.now() + ':' + r.key, status })));
  buildRequests(); save();
}
function reopen(list) {
  list.forEach(c => { edits[c.key] = { sig: c.sig, note: c.note, cents: c.cents }; });
  setClosed(closed.filter(c => !list.includes(c)));
  buildRequests(); save();
}
/* Returns whether a tab opened. ("noopener" would make window.open return null every time.) */
function openVenmo(r) {
  const w = window.open(venmoURL(r), '_blank');
  if (!w) return false;
  try { w.opener = null; } catch (e) {}
  closeRequest(r, 'sent');
  return true;
}
function openRequests(list) {
  $('popup-hint').textContent = '';
  const opened = list.findIndex(r => !openVenmo(r));
  if (opened >= 0) {
    $('popup-hint').textContent = 'Your browser blocked “' + list[opened].label + '”, so it wasn’t marked sent. Allow pop-ups for this page, or open requests one at a time. If Venmo did open, tap Mark sent.';
  }
}
$('queue').addEventListener('click', e => {
  const btn = e.target.closest('[data-act]');
  if (!btn) return;
  const r = findRequest(btn.closest('.req').dataset.id), act = btn.dataset.act;
  if (act === 'open') openRequests([r]);
  else if (act === 'copy') copyText(btn, r.note);
  else if (act === 'undo') reopen([r]);
  else closeRequest(r, act);
});
$('queue').addEventListener('input', e => {
  const card = e.target.closest('.req'), r = card && findRequest(card.dataset.id);
  if (!r || r.status !== 'pending') return;
  if (e.target.classList.contains('req-note')) {
    r.note = e.target.value;
    const len = card.querySelector('.note-len');
    len.textContent = r.note.length + '/' + L.NOTE_MAX;
    len.classList.toggle('over', r.note.length > L.NOTE_MAX);
    card.querySelector('.note-warn').hidden = !L.hasLink(r.note);
  } else {
    r.cents = Math.max(0, Math.round(parseFloat(e.target.value) * 100) || 0);
    updateQueueStats();
  }
  edits[r.key] = { sig: r.sig, note: r.note, cents: r.cents };
  save();
});
$('open-next').addEventListener('click', () => openRequests(pending.slice(0, 1)));
$('open-all').addEventListener('click', () => {
  if (pending.length > 3 && !confirm('Open ' + pending.length + ' Venmo tabs at once? Your browser may ask you to allow pop-ups.')) return;
  openRequests(pending.slice());
});
$('copy-all').addEventListener('click', e => copyText(e.currentTarget,
  pending.concat(closedHere()).map(r => '=== ' + r.label + ' — ' + money(r.cents) + ' [' + r.status + '] ===\n' + r.note).join('\n\n')));
$('reset-status').addEventListener('click', () => {
  const done = closedHere();
  if (confirm('Mark ' + done.length + ' request' + (done.length === 1 ? '' : 's') + ' as not sent? Sending again would charge her twice.')) reopen(done);
});
$('group-mode').addEventListener('change', () => { store(LS.group, $('group-mode').value); buildRequests(); });
$('rebuild-btn').addEventListener('click', () => { edits = {}; buildRequests(); save(); });
$('venmo-user').addEventListener('change', () => store(LS.user, $('venmo-user').value.trim()));
$('back-btn').addEventListener('click', () => goStep(2));

/* ============================== load ============================== */
function clearSession() {
  setRows([]); unreadable = 0; pctMap = {}; selected.clear(); edits = {}; pending = [];
  setClosed(closed.filter(c => c.status === 'sent')); // remember what was sent; skips only last for one CSV
  $('search').value = $('date-from').value = $('date-to').value = '';
}
function loadCSV(text) {
  const res = L.parseCSV(text);
  if (res.error) { alert(res.error); return; }
  clearSession();
  setRows(res.rows); unreadable = res.unreadable;
  const dates = allRows.map(r => r.date).sort((a, b) => parseDate(a) - parseDate(b));
  $('date-from').value = toInputDate(dates[0]);
  $('date-to').value = toInputDate(dates[dates.length - 1]);
  goStep(2);
}
const dz = $('drop-zone');
const readFile = f => {
  if (!f) return;
  const r = new FileReader();
  r.onload = ev => loadCSV(ev.target.result);
  r.onerror = () => alert('Couldn’t read that file.');
  r.readAsText(f);
};
dz.addEventListener('click', () => $('file-input').click());
dz.addEventListener('dragover', e => { e.preventDefault(); dz.classList.add('drag'); });
dz.addEventListener('dragleave', () => dz.classList.remove('drag'));
dz.addEventListener('drop', e => { e.preventDefault(); dz.classList.remove('drag'); readFile(e.dataTransfer.files[0]); });
$('file-input').addEventListener('click', e => e.stopPropagation());
$('file-input').addEventListener('change', e => { readFile(e.target.files[0]); e.target.value = ''; });
$('new-btn').addEventListener('click', () => { clearSession(); goStep(1); });

/* restore prefs and the last session */
applyTheme();
if (load(LS.user)) $('venmo-user').value = load(LS.user);
$('default-pct').value = L.clampPct(load(LS.pct), L.FALLBACK_PCT);
if (load(LS.group)) $('group-mode').value = load(LS.group);
$('rules').value = load(LS.rules) === null ? L.DEFAULT_RULES : load(LS.rules);
applyRules();
setClosed(loadJSON(LS.closed) || []);
const last = loadJSON(LS.session);
if (last && last.rows && last.rows.length) {
  setRows(last.rows); unreadable = last.unreadable; pctMap = last.pctMap; edits = last.edits;
  $('date-from').value = last.from; $('date-to').value = last.to;
  goStep(last.step);
} else goStep(1);

if ('serviceWorker' in navigator && location.protocol !== 'file:') navigator.serviceWorker.register('sw.js').catch(() => {});
