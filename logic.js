/* Pure logic: CSV parsing, splitting, grouping and notes. No DOM access, so
 * `node --test` can load it. All money is in integer cents; charges are
 * positive and credits (returns, statement credits) are negative. */
(function (root) {
  'use strict';

  const FALLBACK_PCT = 45;
  const NOTE_MAX = 280;
  const DEFAULT_RULES = 'cookunity = 50\ncostco gas = 0\ntim & scotts = 0\nbarbershop = 0';
  const MONTHS = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];

  /* ---------- small helpers ---------- */
  const money = c => (c < 0 ? '-' : '') + '$' + (Math.abs(c) / 100).toFixed(2);
  const sum = (list, fn) => list.reduce((s, x) => s + fn(x), 0);
  const parseDate = s => { const [m, d, y] = s.split('/'); return new Date(+y, +m - 1, +d); };
  const prettyDate = s => { const [m, d] = s.split('/'); return MONTHS[+m - 1] + ' ' + (+d); };
  function clampPct(v, fallback) {
    const n = parseInt(v, 10);
    return isNaN(n) ? fallback : Math.min(100, Math.max(0, n));
  }
  /* Each line is rounded once, and totals add the rounded lines, so an itemized note always adds up. */
  const shareOf = (cents, pct) => Math.sign(cents) * Math.round(Math.abs(cents) * pct / 100);

  /* ---------- csv ---------- */
  function splitCSV(text) {
    const rows = []; let row = [], cur = '', q = false;
    const src = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
    const endRow = () => { row.push(cur.trim()); cur = ''; if (row.some(c => c)) rows.push(row); row = []; };
    for (let i = 0; i < src.length; i++) {
      const c = src[i];
      if (q) {
        if (c === '"' && src[i + 1] === '"') { cur += '"'; i++; }
        else if (c === '"') q = false;
        else cur += c;
      } else if (c === '"') q = true;
      else if (c === ',') { row.push(cur.trim()); cur = ''; }
      else if (c === '\n') endRow();
      else cur += c;
    }
    endRow();
    return rows;
  }
  function decodeEntities(s) {
    return s.replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
  }
  function validDate(s) {
    if (!/^\d{1,2}\/\d{1,2}\/\d{4}$/.test(s)) return false;
    const [m, d] = s.split('/'), dt = parseDate(s);
    return dt.getMonth() === +m - 1 && dt.getDate() === +d;
  }
  /* -> {rows, unreadable, error}. row: {id, date, desc, cat, cents, isReturn, matchId} */
  function parseCSV(text) {
    const fail = error => ({ rows: [], unreadable: 0, error });
    const lines = splitCSV(text);
    if (!lines.length) return fail('That file is empty.');
    const header = lines[0].map(s => s.toLowerCase().replace(/[^a-z ]/g, '').trim());
    const col = test => header.findIndex(test);
    const dateIdx = col(h => h === 'transaction date' || h === 'date');
    const descIdx = col(h => h.includes('description'));
    const amtIdx = col(h => h.includes('amount'));
    const catIdx = col(h => h.includes('category'));
    const typeIdx = col(h => h === 'type');
    if (header.includes('posting date')) {
      return fail('That looks like a Chase checking or savings export. This app reads credit card exports.');
    }
    if (dateIdx < 0 || descIdx < 0 || amtIdx < 0) {
      return fail('That doesn’t look like a Chase credit card CSV: it needs Transaction Date, Description and Amount columns.');
    }

    const rows = [], seen = {};
    let unreadable = 0;
    lines.slice(1).forEach(cols => {
      const type = typeIdx >= 0 ? cols[typeIdx] || '' : '';
      const desc = decodeEntities(cols[descIdx] || '');
      const date = cols[dateIdx] || '';
      const amt = (cols[amtIdx] || '').replace(/[$,]/g, '');
      if (!validDate(date) || !/^[-+]?(\d+\.?\d*|\.\d+)$/.test(amt)) { unreadable++; return; }
      const cents = -Math.round(parseFloat(amt) * 100) || 0; // Chase lists charges as negative
      if (!cents) return;
      if (/payment/i.test(type) || (!type && cents < 0 && /payment/i.test(desc))) return;
      // The id comes from the content, so a charge is recognised again in a later, overlapping export.
      const key = [date, desc, cents].join('|');
      seen[key] = (seen[key] || 0) + 1;
      rows.push({
        id: key + '|' + seen[key], date, desc, cents,
        cat: catIdx >= 0 ? decodeEntities(cols[catIdx] || '') : '',
        isReturn: cents < 0 && /return|refund/i.test(type),
        matchId: null
      });
    });
    matchReturns(rows);
    return { rows, unreadable, error: rows.length ? null : 'No charges found in that CSV.' };
  }

  /* Tie each return to its purchase: same merchant, not after the return, exact amount first, then the latest. */
  function matchReturns(rows) {
    const left = new Map(rows.filter(r => r.cents > 0).map(r => [r.id, r.cents]));
    rows.filter(r => r.isReturn).sort((a, b) => parseDate(a.date) - parseDate(b.date)).forEach(ret => {
      const name = cleanDesc(ret.desc).toLowerCase(), when = parseDate(ret.date), need = -ret.cents;
      const best = rows
        .filter(r => r.cents > 0 && left.get(r.id) >= need && parseDate(r.date) <= when && cleanDesc(r.desc).toLowerCase() === name)
        .sort((a, b) => (left.get(b.id) === need) - (left.get(a.id) === need) || parseDate(b.date) - parseDate(a.date))[0];
      if (!best) return;
      ret.matchId = best.id;
      left.set(best.id, left.get(best.id) - need);
    });
  }

  /* ---------- percentages ---------- */
  /* "merchant = 50" per line -> {rules: [{key, pct}], bad: [line]} */
  function parseRules(text) {
    const rules = [], bad = [];
    String(text).split('\n').map(l => l.trim()).filter(Boolean).forEach(l => {
      const m = l.match(/^(.+?)\s*=\s*(\d{1,3})\s*%?$/);
      if (m && +m[2] <= 100) rules.push({ key: m[1].toLowerCase(), pct: +m[2] });
      else bad.push(l);
    });
    return { rules, bad };
  }
  /* Order: set by hand, the matched purchase's %, a merchant rule, then the default.
   * Credits that aren't returns stay unshared until someone decides otherwise. */
  function pctFor(row, ctx) {
    if (ctx.pctMap[row.id] !== undefined) return ctx.pctMap[row.id];
    const purchase = row.matchId && ctx.byId.get(row.matchId);
    if (purchase) return pctFor(purchase, ctx);
    const desc = row.desc.toLowerCase();
    const rule = ctx.rules.find(r => desc.includes(r.key));
    if (rule) return rule.pct;
    return row.cents < 0 && !row.isReturn ? 0 : ctx.defaultPct;
  }

  /* ---------- text ---------- */
  /* Venmo rejects notes that contain links, so scrub anything URL-shaped. */
  const TLDS = 'com|net|org|co|io|gov|edu|us|uk|ca|biz|info|shop|store|app|tv|me|ly|cc|xyz|online|site|club|dev|ai|link';
  const TLD_RE = new RegExp('\\b([a-z0-9][a-z0-9-]*)\\.(?:' + TLDS + ')\\b(?:\\/\\S*)?', 'gi');
  const LINK_RE = new RegExp('(?:https?:\\/\\/|www\\.)\\S+|[\\w.+-]+@[\\w-]+\\.[a-z]{2,}|\\b[a-z0-9][a-z0-9-]*\\.(?:' + TLDS + ')\\b', 'i');
  function stripLinks(s) {
    return String(s)
      .replace(/\b(?:https?|ftp):\/\//gi, ' ')                       // drop the scheme, keep the name
      .replace(/\bwww\./gi, ' ')                                     // drop the www. prefix
      .replace(/[\w.+-]+@[\w-]+\.[a-z]{2,}/gi, ' ')                  // emails
      .replace(TLD_RE, '$1')                                         // saltyseacoffee.com -> saltyseacoffee
      .replace(/\b([a-z0-9][a-z0-9-]*)\.([a-z]{2,63})\b/gi, '$1 $2') // any other x.y -> x y
      .replace(/\s+/g, ' ').trim();
  }
  const hasLink = s => LINK_RE.test(s);

  /* Processor codes that come before the real merchant name, e.g. "SQ *ZURI COFFEE". */
  const PREFIX_RE = /^(?:sq|tst|dd|cl|sp|ic|py|pp|paypal)\s*\*\s*/i;
  function cleanDesc(desc) {
    let s = desc.trim().replace(PREFIX_RE, '')
      .replace(/^((?:amazon|amzn)[^*]*)\*.*$/i, '$1')         // Amazon.com*1A2BC34D5
      .replace(/\*(?=[a-z0-9]*\d)[a-z0-9]{6,}\s*$/i, '')      // other trailing order numbers
      .replace(/\*/g, ' ');
    s = stripLinks(s).replace(/\s+\d{4,}\b/g, '').replace(/#\s*\d+/g, '').replace(/\s+/g, ' ').trim();
    if (!/[a-z]/.test(s)) s = s.toLowerCase().replace(/(^|[^a-z0-9'’])([a-z])/g, (_, a, b) => a + b.toUpperCase());
    return s.slice(0, 26).trim() || 'Charge';
  }

  /* ---------- grouping ---------- */
  function weekStart(d) { return new Date(d.getFullYear(), d.getMonth(), d.getDate() - d.getDay()); }
  function groupOf(r, mode) {
    const d = parseDate(r.date);
    if (mode === 'single') return { key: 'all', label: 'All charges', sort: 0 };
    if (mode === 'day') return { key: 'd:' + r.date, label: prettyDate(r.date), sort: -d.getTime() };
    if (mode === 'week') {
      const a = weekStart(d), b = new Date(a.getFullYear(), a.getMonth(), a.getDate() + 6);
      return {
        key: 'w:' + a.getTime(), sort: -a.getTime(),
        label: MONTHS[a.getMonth()] + ' ' + a.getDate() + ' – ' + MONTHS[b.getMonth()] + ' ' + b.getDate()
      };
    }
    return { key: 'c:' + (r.cat || 'Other'), label: r.cat || 'Other', sort: 0 };
  }
  /* -> {groups: [{key, label, rows, cents}], leftover}. leftover (<= 0) is credit too big for any request to absorb. */
  function groupRows(rows, mode, pctOf) {
    const share = r => shareOf(r.cents, pctOf(r));
    const shared = rows.filter(r => pctOf(r) > 0);
    const byId = new Map(shared.map(r => [r.id, r]));
    const map = new Map();
    shared.forEach(r => {
      const g = groupOf(byId.get(r.matchId) || r, mode); // a return goes with its purchase
      if (!map.has(g.key)) map.set(g.key, Object.assign(g, { rows: [] }));
      map.get(g.key).rows.push(r);
    });
    let groups = [...map.values()];
    groups.forEach(g => { g.cents = sum(g.rows, share); });
    // Venmo can't request a negative amount, so a net credit moves onto the largest request.
    let neg;
    while (groups.length > 1 && (neg = groups.find(g => g.cents < 0))) {
      groups = groups.filter(g => g !== neg);
      const target = groups.reduce((a, b) => (b.cents > a.cents ? b : a));
      target.rows = target.rows.concat(neg.rows);
      target.cents += neg.cents;
    }
    const leftover = Math.min(0, sum(groups, g => Math.min(0, g.cents)));
    groups = groups.filter(g => g.cents > 0).sort((a, b) => a.sort - b.sort || a.label.localeCompare(b.label));
    return { groups, leftover };
  }

  function buildNote(label, rows, mode, pctOf) {
    const share = r => shareOf(r.cents, pctOf(r));
    const total = sum(rows, share);
    // A purchase that was fully returned nets to zero, so leave the pair out.
    const net = {};
    rows.forEach(r => { const k = r.matchId || r.id; net[k] = (net[k] || 0) + share(r); });
    const items = rows.filter(r => net[r.matchId || r.id] !== 0)
      .sort((a, b) => Math.abs(share(b)) - Math.abs(share(a)));
    const pcts = new Set(items.map(pctOf));
    const same = pcts.size === 1 ? [...pcts][0] + '% ' : '';
    const head = stripLinks(mode === 'single' ? 'Your ' + same + 'share of our charges:' : label + ' — your ' + same + 'share:');
    const lines = items.map(r => '• ' + cleanDesc(r.desc) + (r.isReturn ? ' refund' : '') + ' ' + money(share(r)) + (same ? '' : ' (' + pctOf(r) + '%)'));
    for (let k = lines.length; k >= 0; k--) {
      const rest = items.slice(k);
      const more = rest.length ? ['• +' + rest.length + ' more ' + money(sum(rest, share))] : [];
      const note = [head, ...lines.slice(0, k), ...more, 'Total: ' + money(total)].join('\n');
      if (note.length <= NOTE_MAX || k === 0) return note;
    }
  }

  const api = {
    FALLBACK_PCT, NOTE_MAX, DEFAULT_RULES, money, sum, parseDate, clampPct, shareOf,
    parseCSV, parseRules, pctFor, stripLinks, hasLink, cleanDesc, groupRows, buildNote
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.Logic = api;
})(typeof self !== 'undefined' ? self : this);
