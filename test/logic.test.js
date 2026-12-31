const test = require('node:test');
const assert = require('node:assert/strict');
const L = require('../logic.js');

// Invented data, in the format of a Chase credit card export.
const HEAD = 'Transaction Date,Post Date,Description,Category,Type,Amount,Memo\n';
const csv = (...lines) => HEAD + lines.map(l => { const [d, desc, cat, type, amt] = l; return [d, d, desc, cat, type, amt, ''].join(','); }).join('\n') + '\n';
const setup = (text, { pct = 50, pctMap = {}, rules = '' } = {}) => {
  const { rows, ...rest } = L.parseCSV(text);
  const ctx = { pctMap, byId: new Map(rows.map(r => [r.id, r])), rules: L.parseRules(rules).rules, defaultPct: pct };
  return { rows, ...rest, pctOf: r => L.pctFor(r, ctx) };
};
const buy = (date, desc, amt, cat = 'Shopping') => [date, desc, cat, 'Sale', '-' + amt];
const ret = (date, desc, amt, cat = 'Shopping') => [date, desc, cat, 'Return', amt];

test('charges are positive cents, payments are dropped', () => {
  const { rows } = setup(csv(buy('12/01/2026', 'STORE', '10.05'), ['12/02/2026', 'Payment Thank You', '', 'Payment', '900.00']));
  assert.deepEqual(rows.map(r => r.cents), [1005]);
});
test('handles BOM, CRLF, quotes, entities and thousands separators', () => {
  const { rows } = setup('\uFEFF' + HEAD.replace('\n', '\r\n') + '12/01/2026,x,"A &amp; B, ""Inc""",Home,Sale,"-1,234.56",\r\n');
  assert.equal(rows[0].desc, 'A & B, "Inc"');
  assert.equal(rows[0].cents, 123456);
});
test('explains files it cannot use and counts unreadable lines', () => {
  assert.match(L.parseCSV('').error, /empty/);
  assert.match(L.parseCSV('Details,Posting Date,Description,Amount,Type\nDEBIT,12/01/2026,RENT,-5,ACH').error, /checking/);
  assert.match(L.parseCSV('a,b\n1,2').error, /doesn’t look like/);
  assert.equal(L.parseCSV(csv(buy('12/01/2026', 'OK', '1.00'), buy('13/45/2026', 'BAD', '1.00'))).unreadable, 1);
});
test('ids survive re-export, and identical charges stay distinct', () => {
  const a = buy('12/01/2026', 'CAFE', '4.00'), b = buy('12/03/2026', 'SHOP', '9.00');
  const one = setup(csv(a, a)).rows.map(r => r.id), two = setup(csv(b, a, a)).rows.map(r => r.id);
  assert.notEqual(one[0], one[1]);
  assert.deepEqual(two.slice(1), one);
});

test('a return follows the % of its exact purchase and cancels it', () => {
  const { rows, pctOf } = setup(csv(ret('12/05/2026', 'BIGBOX #12', '61.25'), buy('12/05/2026', 'BIGBOX #12', '151.00'), buy('12/01/2026', 'BIGBOX #12', '61.25')));
  assert.equal(rows[0].matchId, rows[2].id);
  const { groups } = L.groupRows(rows, 'day', pctOf);
  assert.deepEqual(groups.map(g => [g.label, g.cents]), [['Dec 5', 7550]]);
  const custom = setup(csv(ret('12/05/2026', 'X', '10.00'), buy('12/01/2026', 'X', '10.00')), { pctMap: { '12/01/2026|X|1000|1': 80 } });
  assert.equal(custom.pctOf(custom.rows[0]), 80);
});
test('one purchase cannot absorb more returns than it cost', () => {
  const { rows } = setup(csv(buy('12/01/2026', 'X', '10.00'), ret('12/02/2026', 'X', '10.00'), ret('12/03/2026', 'X', '10.00')));
  assert.deepEqual(rows.map(r => !!r.matchId), [false, true, false]);
});
test('other credits are kept but unshared until given a %', () => {
  const text = csv(buy('12/01/2026', 'HOTEL', '300.00'), ['12/02/2026', 'PERK CREDIT', 'Fees', 'Adjustment', '100.00']);
  const a = setup(text);
  assert.equal(a.pctOf(a.rows[1]), 0);
  const b = setup(text, { pctMap: { [a.rows[1].id]: 50 } });
  const { groups } = L.groupRows(b.rows, 'day', b.pctOf);
  assert.deepEqual(groups.map(g => g.cents), [10000]); // Dec 2 is a net credit, so it moves onto Dec 1
});
test('credit larger than everything owed is reported, never requested', () => {
  const { rows, pctOf } = setup(csv(buy('12/01/2026', 'A', '10.00'), ret('12/02/2026', 'B', '50.00')));
  assert.deepEqual(L.groupRows(rows, 'day', pctOf), { groups: [], leftover: -2000 });
});

test('percentages: 0 is respected, out-of-range is clamped, blank falls back', () => {
  assert.deepEqual(['0', '150', '-5', ''].map(v => L.clampPct(v, 45)), [0, 100, 0, 45]);
  assert.equal(setup(csv(buy('12/01/2026', 'A', '1.00')), { pct: 0 }).pctOf({ id: 'z', desc: 'A', cents: 1 }), 0);
});
test('merchant rules', () => {
  assert.deepEqual(L.parseRules('Costco Gas = 0\nfoo=50%\nnope\nbar = 101'), {
    rules: [{ key: 'costco gas', pct: 0 }, { key: 'foo', pct: 50 }], bad: ['nope', 'bar = 101']
  });
  const { rows, pctOf } = setup(csv(buy('12/01/2026', 'COSTCO GAS #0999', '50.00')), { rules: 'costco gas = 0' });
  assert.equal(pctOf(rows[0]), 0);
});

test('merchant names are readable', () => {
  const cases = {
    "TRADER JOE'S #123": "Trader Joe's", 'SQ *ZEBRA COFFEE CO.': 'Zebra Coffee Co.', 'TST*THE DINER': 'The Diner', 'TST* FERN': 'Fern',
    'DD *DOORDASH NOODLES': 'Doordash Noodles', 'Amazon.com*1A2BC34D5': 'Amazon', 'AMAZON MKTPL*AB1CD2EF3': 'Amazon Mktpl',
    'UBER *TRIP': 'Uber Trip', 'IN-N-OUT SALEM': 'In-N-Out Salem', 'BlueBird Brewing': 'BlueBird Brewing', 'SHELL 55500012345': 'Shell'
  };
  for (const [raw, want] of Object.entries(cases)) assert.equal(L.cleanDesc(raw), want);
});
test('notes add up, fit Venmo, list the largest first and contain no links', () => {
  const lines = Array.from({ length: 30 }, (_, i) => buy('12/0' + (i % 9 + 1) + '/2026', 'LONG MERCHANT ' + 'ABCDEF'[i % 6] + '.COM', (10.01 + i).toFixed(2), 'Cat' + i % 2));
  const { rows, pctOf } = setup(csv(...lines), { pct: 45 });
  for (const mode of ['single', 'day', 'week', 'category']) {
    const { groups } = L.groupRows(rows, mode, pctOf);
    assert.equal(L.sum(groups, g => g.cents), L.sum(rows, r => L.shareOf(r.cents, 45)));
    for (const g of groups) {
      const note = L.buildNote(g.label, g.rows, mode, pctOf);
      const amounts = [...note.matchAll(/\$(\d+\.\d\d)/g)].map(m => Math.round(m[1] * 100));
      const total = amounts.pop();
      assert.equal(total, g.cents);
      assert.equal(L.sum(amounts, x => x), total);
      assert.equal(amounts[0], Math.max(...g.rows.map(r => L.shareOf(r.cents, 45))));
      assert.ok(note.length <= L.NOTE_MAX);
      assert.ok(!L.hasLink(note));
    }
  }
});
test('a fully returned purchase is left out of the note', () => {
  const { rows, pctOf } = setup(csv(buy('12/01/2026', 'KEEP', '10.00'), buy('12/01/2026', 'BACK', '20.00'), ret('12/02/2026', 'BACK', '20.00')));
  const [g] = L.groupRows(rows, 'day', pctOf).groups;
  assert.equal(L.buildNote(g.label, g.rows, 'day', pctOf), 'Dec 1 — your 50% share:\n• Keep $5.00\nTotal: $5.00');
});
