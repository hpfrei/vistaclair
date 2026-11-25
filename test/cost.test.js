// The one cost rule (public/cost.js): a cache write is priced by its lifetime,
// and every site that prices a call goes through it — sdk-session's request
// cost, a session-totals entry, the agy session's API-equivalent figure and the
// Inspector's cost in the browser.
//
//   node --test test/

const test = require('node:test');
const assert = require('node:assert');
const cost = require('../src/cost');
const { toEntry } = require('../src/session-totals');
const { requestCost: sdkRequestCost } = require('../src/sdk-session');
const { loadInspector, turn } = require('./inspector-sandbox');

// Orchestration run 835116: the SDK's own total_cost_usd was 0.2235062.
const PRICING = { inputCostPerMTok: 4, outputCostPerMTok: 20, cacheReadCostPerMTok: 0.2, cacheCreateCostPerMTok: 5 };
const USAGE_1H = {
  input_tokens: 22, output_tokens: 1164, cache_read_input_tokens: 217451, cache_creation_input_tokens: 19581,
  cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 19581 },
};
const { cache_creation, ...USAGE_NO_SPLIT } = USAGE_1H;
const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-7, `${a} != ${b}`);

test('1-hour cache writes cost 2 x input (run 835116)', () => {
  near(cost.requestCost(USAGE_1H, PRICING), 0.2235062);
});

test('a usage without the split prices every write at the 5-minute rate', () => {
  near(cost.requestCost(USAGE_NO_SPLIT, PRICING), 0.1647632);
  near(cost.requestCost({ ...USAGE_NO_SPLIT, cache_creation: {} }, PRICING), 0.1647632);
  near(cost.requestCost({ ...USAGE_NO_SPLIT, cache_creation: { ephemeral_5m_input_tokens: 19581 } }, PRICING), 0.1647632);
});

test('a mixed split prices each part at its own rate', () => {
  const u = { cache_creation_input_tokens: 1000000, cache_creation: { ephemeral_5m_input_tokens: 400000, ephemeral_1h_input_tokens: 600000 } };
  near(cost.requestCost(u, PRICING), 0.4 * 5 + 0.6 * 8);
});

test('a split that does not add up: the 1-hour tokens at the 1-hour rate, the remainder at the 5-minute rate', () => {
  const u = { cache_creation_input_tokens: 1000000, cache_creation: { ephemeral_5m_input_tokens: 100, ephemeral_1h_input_tokens: 250000 } };
  near(cost.requestCost(u, PRICING), 0.25 * 8 + 0.75 * 5);
  // more 1-hour tokens than writes: never more than the writes
  const over = { cache_creation_input_tokens: 1000000, cache_creation: { ephemeral_1h_input_tokens: 5000000 } };
  near(cost.requestCost(over, PRICING), 8);
});

test('an explicit cacheCreate1hCostPerMTok wins over 2 x input', () => {
  near(cost.requestCost(USAGE_1H, { ...PRICING, cacheCreate1hCostPerMTok: 6 }), 0.2235062 - 19581 * 2 / 1e6 + 0);
  const u = { cache_creation_input_tokens: 1e6, cache_creation: { ephemeral_1h_input_tokens: 1e6 } };
  near(cost.requestCost(u, { ...PRICING, cacheCreate1hCostPerMTok: 6 }), 6);
});

test('the fallbacks stay: cache rates fall back to the input price; nothing without usage or pricing', () => {
  const p = { inputCostPerMTok: 2, outputCostPerMTok: 10 };
  const u = { input_tokens: 1e6, cache_read_input_tokens: 1e6, cache_creation_input_tokens: 1e6 };
  near(cost.requestCost(u, p), 2 + 2 + 2);
  assert.strictEqual(cost.requestCost(null, p), null);
  assert.strictEqual(cost.requestCost(u, null), null);
});

test('sdk-session request cost uses the rule', () => {
  near(sdkRequestCost(USAGE_1H, PRICING), 0.2235062);
  near(sdkRequestCost(USAGE_NO_SPLIT, PRICING), 0.1647632);
});

test('a session-totals entry carries the rule in its cost field', () => {
  near(toEntry(1, { usage: USAGE_1H, pricing: PRICING })[8], 0.2235062);
  near(toEntry(1, { usage: USAGE_NO_SPLIT, pricing: PRICING })[8], 0.1647632);
  near(toEntry(1, { usage: USAGE_1H, model: 'm' }, () => PRICING)[8], 0.2235062);
});

test("the Inspector's cost uses the rule", () => {
  const { mod, dom, document } = loadInspector();
  mod.handleMessage({ type: 'init', sessions: [{ instanceId: 'cli-a', kind: 'cli', status: 'running', label: 'A' }] });
  const box = document.createElement('div');
  document.body.appendChild(box);
  const v = mod.createInstanceView('cli-a');
  box.appendChild(v.root);
  v.setShown(true);
  const t1 = { ...turn('cli-a', 'a1'), usage: USAGE_1H, pricing: PRICING };
  const t2 = { ...turn('cli-a', 'a2'), usage: USAGE_NO_SPLIT, pricing: PRICING };
  mod.handleMessage({ type: 'inspector:snapshot', instanceId: 'cli-a', interactions: [t1, t2], hasMore: false });
  dom.flushFrames();
  const costs = box.querySelectorAll('.entry-cost-label').map(e => e.textContent);
  assert.ok(costs.some(c => /0\.2235|0\.224/.test(c)), `1h turn priced at 0.2235: ${JSON.stringify(costs)}`);
  assert.ok(costs.some(c => /0\.1648|0\.165/.test(c)), `no-split turn priced at 0.1648: ${JSON.stringify(costs)}`);
});
