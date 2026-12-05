// Capability: web-search — `ai.webSearch` — live web/news/video search
//
// One file per capability: the metadata the registry/prompts read, the
// routes.js ctx members it contributes (buildCtx) and the iframe bridge
// methods it dispatches (bridge). See src/apps/capabilities.js for the
// contract and docs/capabilities.md.
//
// Also the stock-media surface (`ai.stock.search/download/status`, `ctx.stock`):
// Pexels + Pixabay with platform-held keys, one cache and one rate limit across
// all apps (stock-media.js). Additive — `ai.webSearch` / `ctx.webSearch` are unchanged.

const { safeJoin } = require('../../utils');

module.exports = {
  key: 'web-search',
  title: 'Web Search',
  core: false,
  gated: true,
  cost: 'metered',
  revocable: true,
  audiences: ['owner', 'user'],
  spend: { service: 'web-search', units: { 'ai.webSearch': 'request', 'ai.stock.search': 'request', 'ai.stock.download': 'request', 'ai.stock.status': 'free' } },
  methods: ['ai.webSearch', 'ai.stock.search', 'ai.stock.download', 'ai.stock.status'],
  prefixes: ['ai.stock.'],
  impliedBy: ['ai'],
  runtime: ['webSearch'],
  ctx: ['webSearch', 'stock'],
  keywords: /\b(web search|search the web|internet search|search online|brave search|search results|news search|look(ing)? up online|stock (footage|video|videos|photos?|images?|media)|b-?roll|pexels|pixabay)\b/i,
  summary: '`ai.webSearch`, `ai.stock.search` — web search, stock video/photos',
  migration: 'A search API called via `http.fetch` with an app-held key → `ai.webSearch`.',

  buildCtx(app) {
    // Brave web search. Key comes from the platform secrets store
    // ('brave-search', set in Apps > AI Config). See _api-reference.md "Web Search".
    const dir = app.dir;
    const name = app.name;
    return {
      webSearch: (params) => require('../web-search').aiWebSearch(app.name, params),
      // Stock footage / photos (Pexels, Pixabay): platform keys, shared 24 h cache, shared rate limit.
      // `download` writes the app-relative `out`; only hits a search returned can be downloaded.
      stock: {
        search: (params) => require('../stock-media').aiStockSearch(name, params),
        download: async (params) => {
          const stock = require('../stock-media');
          const p = params || {};
          const outFile = stock.resolveOut((rel) => safeJoin(dir, rel), p.out);
          return stock.aiStockDownload(name, p, { outFile, outRel: p.out });
        },
        status: () => require('../stock-media').status(),
      },
    };
  },

  bridge: {
    'ai.webSearch': (app, params) => require('../web-search').aiWebSearch(app.name, params),
    'ai.stock.search': (app, params) => require('../stock-media').aiStockSearch(app.name, params),
    'ai.stock.download': async (app, params) => {
      const stock = require('../stock-media');
      const p = params || {};
      const outFile = stock.resolveOut((rel) => app.resolvePath(rel), p.out);
      return stock.aiStockDownload(app.name, p, { outFile, outRel: p.out });
    },
    'ai.stock.status': async () => require('../stock-media').status(),
  },

  horst: {
    lane: {
      direct: {
        'ai.webSearch': { deferred: 'the chat runs with the model\'s own WebSearch / WebFetch' },
        'ai.stock.search': { deferred: 'no chat request for stock footage yet; the files land in an app folder' },
        'ai.stock.download': { deferred: 'writes into an app folder; Horst has none' },
        'ai.stock.status': { deferred: 'search reports an unusable provider itself' },
      },
    },
  },
};
