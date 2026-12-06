// Capability: print — `ctx.print.status/printers/pdf/job/cancel` — print a PDF on a printer the owner set up (CUPS) on this host or a linked one, only when the owner allowed this app
//
// One file per capability: the metadata the registry/prompts read, the
// routes.js ctx members it contributes (buildCtx) and the iframe bridge
// methods it dispatches (bridge). See src/apps/capabilities.js for the
// contract and docs/capabilities.md. The engine is
// platform-print.js (+ print-fleet.js for the printers of linked hosts); the
// app's identity is app.name, never a parameter.
// Owner-side methods (printer list, settings, test page, job log) are the
// Setup → Drucker panel's (index.js `app:print:*`), not part of this surface.

module.exports = {
  key: 'print',
  title: 'Printing',
  core: false,
  gated: true,
  methods: ['print.status', 'print.printers', 'print.pdf', 'print.job', 'print.cancel'],
  prefixes: ['print.'],
  ctx: ['print'],
  keywords: /\b(print(er|ing)?|drucken|drucker|cups|print (a |the )?(pdf|sheet|page)|worksheet|practice sheet)\b/i,
  summary: '`print.pdf/printers` — print a PDF',
  migration: 'App-private `lp` / `lpr` / `cupsd` shell-outs, `window.print()` buttons that need the browser\'s own printer, and e-mailing a PDF "to print" → `ctx.print.pdf({ pdf, title })` (gated by the owner in Setup → Drucker); show the button only when `status().available`.',
  visibility: { standalone: false },

  buildCtx(app) {
    const name = app.name;
    return {
      print: {
        status: () => require('../platform-print').status(name),
        printers: () => require('../platform-print').printers(name),
        pdf: (params) => require('../platform-print').printPdf(name, params || {}),
        job: (jobId) => require('../platform-print').job(name, jobId),
        cancel: (jobId) => require('../platform-print').cancel(name, jobId),
      },
    };
  },

  bridge: {
    'print.status': async (app) => require('../platform-print').status(app.name),
    'print.printers': async (app) => require('../platform-print').printers(app.name),
    'print.pdf': async (app, params) => require('../platform-print').printPdf(app.name, params || {}),
    'print.job': async (app, params) => require('../platform-print').job(app.name, params?.jobId),
    'print.cancel': async (app, params) => require('../platform-print').cancel(app.name, params?.jobId),
  },

  horst: {
    lane: {
      default: 'never',
      direct: {
        'print.status': { deferred: 'the owner sees printer state in Setup → Drucker; no chat need yet' },
        'print.printers': { deferred: 'the owner sees local and fleet printers in Setup → Drucker; no chat need yet' },
        'print.job': { deferred: 'the owner sees the job list in Setup → Drucker; no chat need yet' },
      },
      why: 'print.pdf puts paper out of the house: a physical, outward act with a per-app page cap the owner set. Horst does not print; the owner (or an app the owner allowed) does.',
    },
    brief: 'print: apps may print a PDF on the owner\'s CUPS printers, here or on a linked host, when enabled in Setup → Drucker (Horst does not print)',
  },
};
