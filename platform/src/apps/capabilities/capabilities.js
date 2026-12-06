// Capability: capabilities — feature detection — the platform surface available to this app, on both surfaces
//
// One file per capability: the metadata the registry/prompts read, the
// routes.js ctx members it contributes (buildCtx) and the iframe bridge
// methods it dispatches (bridge). See src/apps/capabilities.js for the
// contract and docs/capabilities.md.
//
// Open-world: `has`/`list` report the PLATFORM's surface for the app's profile
// (everything is granted; manifest declarations are advertisements). `legacy`
// = the manifest has no `capabilities` object, i.e. advertises nothing.

module.exports = {
  key: 'capabilities',
  title: 'Capabilities and full-screen mode',
  headings: ['Capabilities and full-screen mode'],
  core: true,
  gated: false,
  cost: 'free',
  audiences: ['owner', 'user', 'anonymous'],
  methods: ['capabilities.list'],
  ctx: ['capabilities'],
  keywords: /\b(feature[- ]detect|which capabilities|granted capabilities|advertised capabilities)\b/i,
  summary: '`ctx.capabilities.has/list` — feature-detect this platform',

  buildCtx(app) {
    return { capabilities: { has: (key) => app.caps.has(key), list: () => app.caps.list() } };
  },

  bridge: {
    'capabilities.list': async (app) => ({ capabilities: app.caps.list(), legacy: app.legacy }),
  },

  // ---- Horst facet: read-only tools ------------------------------------------
  horst: {
    lane: { direct: { 'capabilities.list': 'capabilities_list' } },
    kinds: {
      // Staged by Horst's platform_call (agent/horst-call.js) when a batch is
      // above $0.50 with what ran without a tap in the last 15 minutes,
      // unpriced, or asked in a conversation that read untrusted content. The
      // launcher re-prices and runs the frozen calls as one Horst-route job.
      'platform.call': {
        identity: null, // each request is its own run, never a duplicate
        label: 'Run platform calls for Horst',
        about: 'Runs the platform methods (video, pictures, speech, music, a text model) Horst called from your chat, at the price shown. The files come back to that chat.',
        pinNote: 'A costly, unpriced or untrusted-context platform call is always the owner\'s tap.',
        ceiling: 'propose',
        defaultLevel: 'propose',
        validate(p) {
          const { req } = require('../horst-facet');
          const registry = require('../capabilities');
          req(p, 'conversationId');
          if (!Array.isArray(p.calls) || !p.calls.length || p.calls.length > 4) throw new Error('calls must hold 1 to 4 calls');
          for (const [i, c] of p.calls.entries()) {
            const found = c && registry.callOf(c.member);
            if (!found) throw new Error(`call ${i + 1}: "${c && c.member}" has no call contract`);
            if (!c.params || typeof c.params !== 'object' || Array.isArray(c.params)) throw new Error(`call ${i + 1}: params must be an object`);
            const { call } = found;
            const extra = call.askFor && c.params.model ? call.askFor(c.params.model) : [];
            const allowed = new Set([...call.ask, ...call.optional, ...extra]);
            const stray = Object.keys(c.params).filter((k) => !allowed.has(k));
            if (stray.length) throw new Error(`call ${i + 1}: params outside the contract: ${stray.join(', ')}`);
            const q = c.quote;
            if (!q || !(q.usd === null || (typeof q.usd === 'number' && q.usd >= 0)) || typeof q.basis !== 'string') throw new Error(`call ${i + 1}: quote must be { usd: number|null, basis }`);
          }
          if (p.chatId != null && !/^-?\d+$/.test(String(p.chatId))) throw new Error('chatId must be a Telegram chat id');
          if (p.plan !== undefined && (typeof p.plan !== 'string' || !p.plan.trim() || p.plan.length > 500)) throw new Error('plan must be a non-empty string of at most 500 characters');
          for (const f of ['reasons', 'taint']) if (p[f] !== undefined && (!Array.isArray(p[f]) || p[f].some((x) => typeof x !== 'string'))) throw new Error(`${f} must be a list of strings`);
        },
        describe: (p) => `Run ${(p.calls || []).map((c) => `${c.member} ${c.params && c.params.model ? c.params.model : ''}`.trim()).join(', ')} — ${usd(p.totalUsd)}`.slice(0, 200),
        // Plan first, then each call (model, params, quote), the total and why
        // it is a card — the untrusted content named when that is the reason.
        card: (p) => {
          const calls = (Array.isArray(p.calls) ? p.calls : []).map((c) => ({ member: c.member, params: c.params || {}, quote: c.quote || { usd: null, basis: '' } }));
          return {
          icon: '💸',
          title: `Run ${calls.length} platform call${calls.length === 1 ? '' : 's'} — ${usd(p.totalUsd)}`,
          fields: [
            p.plan
              ? { label: 'Plan', kind: 'longtext', value: p.plan, chars: p.plan.length }
              : { label: 'Plan', kind: 'text', value: calls.map((c) => `${c.member} with ${c.params.model || 'no model'}`).join('; ') || 'no calls' },
            ...calls.map((c, i) => ({
              label: `${i + 1}. ${c.member} · ${c.params.model || '—'} · ${usd(c.quote.usd)}`,
              kind: 'code',
              value: `${JSON.stringify(c.params, null, 2)}\nprice: ${c.quote.basis}`,
            })),
            { label: 'Total', kind: 'text', value: `${usd(p.totalUsd)}${p.windowUsd ? ` (+ ${usd(p.windowUsd)} already run without a tap in the last 15 minutes)` : ''}` },
            { label: 'Why a card', kind: 'longtext', value: (p.reasons || []).join('\n') || 'Horst asked for your tap' },
          ],
          footer: `Runs in the background; the files come back to ${p.chatId != null ? 'this Telegram chat' : 'the Horst chat'}. Refused if the price has risen by then.`,
          };
        },
        execute(p, proposal, helpers) {
          const fn = helpers && helpers.launcher ? helpers.launcher('platform.call') : null;
          if (!fn) throw new Error('platform.call launcher not registered (Horst is not initialized)');
          return fn(p, proposal);
        },
      },
    },
    tools: [
      {
        def: {
          name: 'capabilities_list',
          description: 'The platform\'s capability registry: every capability key with title, one-line summary, whether it is part of the platform baseline (`core`), plus which installed apps advertise it in their manifest (an advertisement documents use — every app can call everything). With { key, member }: that member\'s lane, its platform_call contract (what to ask the owner, options, prices, limits) and its API reference section. Read-only.',
          inputSchema: { type: 'object', properties: {
            key: { type: 'string', description: 'One capability key for its full detail (bridge methods, ctx members, Horst senses/tools/kinds).' },
            member: { type: 'string', description: 'With key: one member (a bridge method, e.g. "ai.video.generate") — its Horst lane, its platform_call contract (the fields to ask the owner for, with options, prices and limits) and its API reference section.' },
          } },
        },
        handler: async (args) => {
          const registry = require('../capabilities');
          const appManager = require('../app-manager');
          const { textResult } = require('../horst-facet');
          if (args.member) {
            const d = require('../agent/horst-call').describeMember(String(args.member));
            if (!d || (args.key && d.capability !== args.key)) return textResult(`Unknown member "${args.member}"${args.key ? ` of capability "${args.key}"` : ''}.`);
            return textResult({ ...d, reference: referenceSection(d.capability) });
          }
          const apps = appManager.list().map((a) => ({ name: a.name, caps: a.capabilities && typeof a.capabilities === 'object' ? a.capabilities : null }));
          const advertisedBy = (cap) => apps.filter((a) => a.caps && registry.declarationSatisfies(a.caps, cap.key)).map((a) => a.name);
          if (args.key) {
            const cap = registry.get(args.key);
            if (!cap) return textResult(`Unknown capability "${args.key}".`);
            return textResult({
              key: cap.key, title: cap.title, summary: cap.summary, core: cap.core,
              methods: cap.methods, ctx: cap.ctx, visibility: cap.visibility,
              horst: { senses: cap.horst.senses.map((s) => s.kind), tools: cap.horst.tools.map((t) => t.def.name), kinds: Object.keys(cap.horst.kinds) },
              advertisedBy: advertisedBy(cap),
            });
          }
          const rows = registry.all().map((cap) => ({ key: cap.key, title: cap.title, core: cap.core, summary: cap.summary.slice(0, 140), advertisedBy: advertisedBy(cap) }));
          return textResult(rows);
        },
      },
    ],
  },
};

// '$0.56', or 'unpriced'.
function usd(v) {
  return v == null ? 'unpriced' : `$${(Math.round(v * 10000) / 10000).toFixed(v > 0 && v < 0.01 ? 4 : 2)}`;
}

// The capability's <!-- API:SECTION --> block of _api-reference.md (what an
// app session reads about it), markers stripped, capped.
const REFERENCE_CAP = 6000;
function referenceSection(key) {
  try {
    const src = require('fs').readFileSync(require('path').join(__dirname, '..', 'prompts', '_api-reference.md'), 'utf8');
    const start = src.indexOf(`<!-- API:SECTION key=${key} -->`);
    if (start < 0) return null;
    const end = src.indexOf('<!-- /API:SECTION -->', start);
    const body = src.slice(start, end < 0 ? undefined : end).replace(/<!--[\s\S]*?-->\n?/g, '').trim();
    return body.length > REFERENCE_CAP ? `${body.slice(0, REFERENCE_CAP)}…` : body;
  } catch { return null; }
}
