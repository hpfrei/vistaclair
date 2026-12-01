// The "Carry over" block of the start modal (public/new-cli.js): the server's offer (newCli.carryOver), shown only
// while the selected method is the offering one, answered before the method entry. No DOM: the pure helpers.
//
//   node --test test/method-new-carry-client.test.js

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

function dialogApi() {
  const ctx = { window: {} };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'public', 'new-cli.js'), 'utf8'), ctx);
  return ctx.window.newCliDialog;
}

const LABELS = { mode: { simple: 'Simple CLI', orchestrator: 'Orchestrator CLI' }, auth: { apikey: 'API key', subscription: 'Claude subscription' } };
const plain = (v) => JSON.parse(JSON.stringify(v));
const NC = { carryOver: { method: 'alpha', from: 'abc123', question: 'This directory has open work from run abc123 (2 open rows, started 2026-11-30). Carry it onto the board?' } };
const base = { mode: 'orchestrator', engine: 'sdk', auth: 'apikey', model: 'opus[1m]', map: {} };

test('carryOverShown: only for the offering method, only with an offer', () => {
  const d = dialogApi();
  assert.strictEqual(d.carryOverShown(NC, { method: 'alpha' }), true);
  assert.strictEqual(d.carryOverShown(NC, { method: 'beta' }), false);
  assert.strictEqual(d.carryOverShown(NC, { method: null }), false);
  assert.strictEqual(d.carryOverShown({}, { method: 'alpha' }), false);
  assert.strictEqual(d.carryOverShown(null, { method: 'alpha' }), false);
  assert.strictEqual(d.carryOverShown({ carryOver: { method: 'alpha' } }, { method: 'alpha' }), false, 'no question, no block');
});

test('answerOf: carryOver sits before method, and only when shown and chosen', () => {
  const d = dialogApi();
  const without = plain(d.answerOf({ ...base, method: 'alpha' }, LABELS, NC));
  assert.deepStrictEqual(without.map((a) => a.id), ['mode', 'auth', 'model', 'method'], 'not chosen: nothing');
  for (const carry of ['yes', 'no']) {
    const a = plain(d.answerOf({ ...base, method: 'alpha', carry }, LABELS, NC));
    assert.deepStrictEqual(a.map((x) => x.id), ['mode', 'auth', 'model', 'carryOver', 'method']);
    assert.deepStrictEqual(a[3], { id: 'carryOver', question: 'Carry over', answer: carry });
    assert.deepStrictEqual(a.filter((x) => x.id !== 'carryOver'), without);
  }
  // Chosen, then another method selected: the block is hidden, so the answer is not sent.
  assert.ok(!plain(d.answerOf({ ...base, method: 'beta', carry: 'yes' }, LABELS, NC)).some((x) => x.id === 'carryOver'));
  // Without the offer (or without nc, as before) it never appears.
  assert.ok(!plain(d.answerOf({ ...base, method: 'alpha', carry: 'yes' }, LABELS, {})).some((x) => x.id === 'carryOver'));
  assert.ok(!plain(d.answerOf({ ...base, method: 'alpha', carry: 'yes' }, LABELS)).some((x) => x.id === 'carryOver'));
});

test('answerOf: second, carryOver, method in that order', () => {
  const d = dialogApi();
  const a = plain(d.answerOf({ ...base, method: 'alpha', second: 'separate', carry: 'no' }, LABELS, NC));
  assert.deepStrictEqual(a.slice(-3).map((x) => x.id), ['second', 'carryOver', 'method']);
});
