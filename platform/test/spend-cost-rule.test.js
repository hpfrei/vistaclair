// The ledger's cost follows core's one cost rule (public/cost.js, docs/spend.md
// "Cost rule"): the platform keeps its own arithmetic (the seam), this test
// keeps the two equal over the cases that matter.
//
//   node --test platform/test/

const test = require('node:test');
const assert = require('node:assert');
const core = require('../../public/cost.js');
const { computeCost } = require('../src/apps/spend-ledger');

const P = { inputCostPerMTok: 4, outputCostPerMTok: 20, cacheReadCostPerMTok: 0.2, cacheCreateCostPerMTok: 5 };
const W = (n, h) => ({ cache_creation_input_tokens: n, ...(h === undefined ? {} : { cache_creation: { ephemeral_1h_input_tokens: h } }) });

test('run 835116: 1-hour writes at 2 x input', () => {
  const u = { input_tokens: 22, output_tokens: 1164, cache_read_input_tokens: 217451, ...W(19581, 19581) };
  assert.ok(Math.abs(computeCost(u, P) - 0.2235062) < 1e-7);
  const { cache_creation, ...flat } = u;
  assert.ok(Math.abs(computeCost(flat, P) - 0.1647632) < 1e-7);
});

test('the ledger and core agree', () => {
  const pricings = [P, { ...P, cacheCreate1hCostPerMTok: 6 }, { inputCostPerMTok: 2, outputCostPerMTok: 10 }, null];
  const usages = [W(1e6, 1e6), W(1e6, 4e5), W(1e6, 5e6), W(1e6), W(0, 0), { input_tokens: 5 }, { ...W(100, 40), input_tokens: 9, output_tokens: 3, cache_read_input_tokens: 7 }, null];
  for (const p of pricings) for (const u of usages) {
    const a = computeCost(u, p), b = core.requestCost(u, p);
    if (a == null || b == null) assert.strictEqual(a, b);
    else assert.ok(Math.abs(a - b) < 1e-12, JSON.stringify([u, p, a, b]));
  }
});
