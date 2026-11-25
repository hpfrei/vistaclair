// The API-equivalent cost of one model call, from its usage and its pricing.
// ONE implementation for every site that prices a call: the proxy's session
// totals, the SDK and agy sessions, the Inspector (this file is loaded in the
// page by public/index.html and in Node through src/cost.js), and the
// platform's metering follows the same rule (docs/spend.md, "Cost rule").
//
// Rates are USD per million tokens. A cache write is priced by its lifetime:
// the 1-hour tokens (usage.cache_creation.ephemeral_1h_input_tokens) at
// cacheCreate1hCostPerMTok (2 x input when the pricing has none), the rest of
// usage.cache_creation_input_tokens (the 5-minute tokens, and the remainder
// when the split is missing or does not add up) at cacheCreateCostPerMTok.
(function (root) {
  const num = (v) => (typeof v === 'number' && isFinite(v) && v > 0 ? v : 0);

  // The cache-write tokens split by lifetime: { h1, m5 } (m5 = n - h1).
  function cacheWriteTokens(usage) {
    const n = num(usage && usage.cache_creation_input_tokens);
    const h1 = Math.min(n, num(usage && usage.cache_creation && usage.cache_creation.ephemeral_1h_input_tokens));
    return { h1, m5: n - h1 };
  }

  // The cost of each part and their sum: { input, output, cacheRead,
  // cacheWrite, total }; null without usage or pricing.
  function costBreakdown(usage, pricing) {
    if (!pricing || !usage) return null;
    const ip = num(pricing.inputCostPerMTok);
    const per = (tokens, rate) => num(tokens) * rate / 1e6;
    const w = cacheWriteTokens(usage);
    const out = {
      input: per(usage.input_tokens, ip),
      output: per(usage.output_tokens, num(pricing.outputCostPerMTok)),
      cacheRead: per(usage.cache_read_input_tokens, num(pricing.cacheReadCostPerMTok) || ip),
      cacheWrite: per(w.m5, num(pricing.cacheCreateCostPerMTok) || ip)
        + per(w.h1, num(pricing.cacheCreate1hCostPerMTok) || 2 * ip),
    };
    out.total = out.input + out.output + out.cacheRead + out.cacheWrite;
    return out;
  }

  // The cost in USD, or null without usage or pricing.
  function requestCost(usage, pricing) {
    const b = costBreakdown(usage, pricing);
    return b ? b.total : null;
  }

  const api = { requestCost, costBreakdown, cacheWriteTokens };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.vcCost = api;
})(typeof window !== 'undefined' ? window : globalThis);
