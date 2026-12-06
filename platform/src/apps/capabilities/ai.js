// Capability: ai — `ai.prompt` (with `sessionTag`/`meterKey`/`effort`/`maxOutputTokens`/`images`/`readRoots`), `ai.models`, `ai.usage`, `fs.requestReadGrant`, `fs.readGrants`, `pickModel`, `askAI`, `parseAIResponse`
//
// One file per capability: the metadata the registry/prompts read, the
// routes.js ctx members it contributes (buildCtx) and the iframe bridge
// methods it dispatches (bridge). See src/apps/capabilities.js for the
// contract and docs/capabilities.md.

// fs.requestReadGrant args: ({ app } | { path }, reason?); the object may
// also carry `reason` and `includeData` (the Bridge's one params object).
function readGrantArgs(target, reason) {
  const t = target && typeof target === 'object' && !Array.isArray(target) ? target : {};
  const pick = t.app !== undefined && t.app !== null ? { app: t.app } : { path: t.path };
  if (t.app !== undefined && t.app !== null && t.path !== undefined && t.path !== null) pick.path = t.path;
  return [target && typeof target === 'object' ? pick : target, reason ?? t.reason, { includeData: t.includeData ?? false }];
}

// The answer ceiling of an ai.prompt Horst runs (platform_call): forced, and
// priced in full by its quote.
const PROMPT_OUTPUT_CEILING = 4000;

module.exports = {
  key: 'ai',
  title: 'AI',
  core: true,
  gated: true,
  cost: 'metered',
  revocable: true,
  audiences: ['owner', 'user'],
  spend: { service: 'ai-service', units: { 'ai.prompt': 'tokens', 'ai.models': 'free', 'ai.usage': 'free', 'fs.requestReadGrant': 'free', 'fs.readGrants': 'free' } },
  // fs.requestReadGrant / fs.readGrants: owner-granted, read-only roots for
  // `readRoots` (exact names; fs.js keeps the `fs.` prefix). The engine is
  // ai-read-grants.js; the path rules are ai-read-scope.js (docs/ai-read-scope.md).
  methods: ['ai.prompt', 'ai.models', 'ai.usage', 'fs.requestReadGrant', 'fs.readGrants'],
  runtime: ['askAI', 'getModels', 'pickModel', 'parseAIResponse'],
  ctx: ['aiPrompt', 'aiUsage', 'aiRequestReadGrant', 'aiReadGrants'],
  // aiRequestReadGrant stages a governance card, which an own-process app's
  // runner does not hold.
  visibility: { standalone: 'partial' },
  // ai.prompt params beyond message/model/…: `effort` ('low'|'medium'|'high'|'xhigh'|'max' → `claude --effort`)
  // and `maxOutputTokens` (1–128000 → CLAUDE_CODE_MAX_OUTPUT_TOKENS), validated in ai-run-output.js
  // `runControls`, both off by default. A result may carry `continued` / `truncated` / `stopReason`
  // (the output-token limit; ai-run-output.js `buildRunResult`).
  // `images` ([{ path | base64 | dataUri | artifact, mimeType? }], optional): vision input, sent
  // natively as image blocks; validated and refused (E_NO_VISION / E_IMAGE_LIMIT / E_BAD_PARAMS)
  // by the engine, ai-images.js `prepareImages`. `ai.models` entries carry `vision`, `maxImages`,
  // `maxImageBytes`, `imageMimeTypes`; `ai.models({ vision: true })` lists only those models.
  keywords: /\b(ai|llm|prompt|claude|gpt|summari[sz]e|classify|vision)\b/i,
  summary: '`ai.prompt`/`ai.models`/`ai.usage`, `pickModel`, `askAI`, `parseAIResponse`',
  // What the app's AI may use when the work is done for an app user or an
  // anonymous visitor (the external ceiling, ai-power.js). Undeclared = text
  // only. The owner, Horst and the app's own background work are not limited.
  manifest: {
    aiExternal: {
      summary: '`aiExternal: { tools, readRoots?, writeRoots? }` — the tools (built-ins and `mcp__app-tools__…` names) an AI run may use for app users and visitors; roots relative to the app directory, writes only inside `.data/` or `workspaces/`',
      parse(value) {
        const none = { declared: false, tools: [], readRoots: null, writeRoots: [] };
        if (!value || typeof value !== 'object' || Array.isArray(value)) return none;
        const strings = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string' && x.trim() && x.length <= 300).map((x) => x.trim()) : []);
        return {
          declared: true,
          tools: strings(value.tools),
          readRoots: Array.isArray(value.readRoots) ? strings(value.readRoots) : null,
          writeRoots: strings(value.writeRoots),
        };
      },
    },
  },
  migration: 'Custom AI retry/backoff loops → the built-in `retries: N` param. `exec` + `claude -p` → `ai.prompt`. Hand-rolled per-user op counters as spend proxies → `meterKey` on `ai.prompt` + `ai.usage` (real token/cost accounting).',

  buildCtx(app) {
    const ai = require('../ai-service');
    const grants = require('../ai-read-grants');
    const out = {
      aiPrompt: (params) => ai.aiPrompt(app.name, app.dir, params),
      // Per-app spend ledger (fed automatically by every metered call; pass
      // meterKey on aiPrompt to attribute spend to an end user). Read-only;
      // takes the params of `ai.usage` ({ meterKey?, days?, from?, to?, groupBy? }).
      aiUsage: (params) => ai.aiUsageQuery(app.name, app.dir, params),
      // Owner-granted read-only roots: ask (the owner decides on a card) and list.
      aiRequestReadGrant: (target, reason) => grants.request(app.name, ...readGrantArgs(target, reason)),
      aiReadGrants: () => grants.list(app.name),
    };
    if (app.profile === 'standalone') delete out.aiRequestReadGrant;
    return out;
  },

  bridge: {
    'ai.prompt': (app, params) => require('../ai-service').aiPrompt(app.name, app.dir, params),
    // Same function as ctx.aiUsage: one code path, so routes.js and the iframe read the same ledger answer.
    'ai.usage': async (app, params) => require('../ai-service').aiUsageQuery(app.name, app.dir, params),
    'ai.models': async (app, params) => require('../ai-service').modelsPayload(params),
    // Same engine functions as ctx.aiRequestReadGrant / ctx.aiReadGrants.
    'fs.requestReadGrant': (app, params) => require('../ai-read-grants').request(app.name, ...readGrantArgs(params, params?.reason)),
    'fs.readGrants': async (app) => require('../ai-read-grants').list(app.name),
  },

  // ---- Horst facet: senses ---------------------------------------------------
  horst: {
    lane: {
      direct: {
        'ai.models': { deferred: 'the daily model review reads the registry; no chat question needs the list yet' },
        // A text model the owner names, with no tools and a capped answer
        // (platform_call; docs/horst-call.md): to compare models, or to hand a
        // text to another model. The quote prices input chars / 3.5 and the
        // whole output ceiling at the model's registry prices.
        'ai.prompt': { call: {
          ask: ['model', 'message'],
          optional: ['systemPrompt'],
          fixed: { allowedTools: [], maxOutputTokens: PROMPT_OUTPUT_CEILING },
          models: () => require('../ai-service').listModelsResolved()
            .filter((m) => (m.lifecycle || 'current') !== 'retired' && !m.disabled)
            .map((m) => ({ id: m.name, provider: m.providerKey || 'custom', usable: !!m.usable, inputUsdPerMTok: m.inputCostPerMTok ?? null, outputUsdPerMTok: m.outputCostPerMTok ?? null })),
          options: () => ({ message: { note: `the whole prompt; the answer is capped at ${PROMPT_OUTPUT_CEILING} tokens and the model has no tools` } }),
          quote: (p) => {
            const m = require('../ai-service').listModelsResolved().find((x) => x.name === p.model || x.modelId === p.model);
            const chars = String(p.message || '').length + String(p.systemPrompt || '').length;
            if (!m || m.inputCostPerMTok == null || m.outputCostPerMTok == null) return { usd: null, basis: `${p.model} has no registry price` };
            const inTok = Math.ceil(chars / 3.5);
            const usd = Math.round((inTok * m.inputCostPerMTok) + (PROMPT_OUTPUT_CEILING * m.outputCostPerMTok)) / 1e6;
            return { usd, basis: `~${inTok} input tokens × $${m.inputCostPerMTok}/M + up to ${PROMPT_OUTPUT_CEILING} output tokens × $${m.outputCostPerMTok}/M (${p.model})` };
          },
          examples: [{ params: { model: 'claude-sonnet-5-5', message: 'Say hello in one word.' } }],
        } },
      },
      never: ['ai.usage', 'fs.requestReadGrant', 'fs.readGrants'],
      why: 'ai.prompt is direct only through platform_call: the model the owner names, no tools, the answer capped (Horst himself stays the chat model); ai.usage is the calling app\'s own ledger (Horst reads spend_status); read grants are an app asking the owner, decided on the ai.readGrant card',
    },
    brief: 'ai: one-shot model calls for apps and for Horst himself (the proxy meters every call)',
    senses: [
      { kind: 'ai:failed', description: 'An AI call failed (the model process exited with an error)', defaultPolicy: 'agenda' },
      { kind: 'ai:auth-required', description: 'Claude is not authenticated — every AI call fails until `claude login` is run', defaultPolicy: 'notify' },
      { kind: 'ai:model-substituted', description: 'An app asked for a retired model and was mapped to its replacement — the app should be updated', defaultPolicy: 'notify' },
      { kind: 'ai:model-unavailable', description: 'An app called a text or media model that is unknown or gone at the vendor; the call failed', defaultPolicy: 'notify' },
      { kind: 'ai:default-missing', description: 'The daily model review found a configured default model (or voice) gone; calls fall back meanwhile', defaultPolicy: 'notify' },
    ],
    wire({ publish }) {
      let authAnnounced = false;
      return require('../ai-service').observe((ev) => {
        if (ev.type === 'substituted') {
          publish('ai:model-substituted', { app: ev.app, deadModel: ev.deadModel, replacement: ev.replacement },
            { dedupeKey: `ai-model:${ev.app}:${ev.deadModel}`, summary: `${ev.app} asked for retired model ${ev.deadModel} → ${ev.replacement}`.slice(0, 120) });
          return;
        }
        // Both deduped at the source: once per app+method+model per process,
        // once per target+model in the review's state file.
        if (ev.type === 'unavailable') {
          publish('ai:model-unavailable', { app: ev.app, method: ev.method, model: ev.model, reason: ev.reason },
            { dedupeKey: `ai-unavailable:${ev.app}:${ev.method}:${ev.model}`, summary: `${ev.app}: ${ev.method} model "${ev.model}" is ${ev.reason === 'gone' ? 'no longer available' : ev.reason} — the call failed`.slice(0, 160) });
          return;
        }
        if (ev.type === 'default-missing') {
          const what = ev.voice ? `voice "${ev.voice}" of ${ev.model}` : `"${ev.model}"`;
          publish('ai:default-missing', { target: ev.target, model: ev.model, voice: ev.voice || null, reason: ev.reason, candidate: ev.candidate || null },
            { dedupeKey: `ai-default:${ev.target}:${ev.model}`, summary: `${ev.label || ev.target}: ${what} is ${ev.reason}${ev.candidate ? ` — proposed ${ev.candidate}` : ' — no replacement found'}`.slice(0, 200) });
          return;
        }
        if (ev.type !== 'failed') return;
        if (ev.auth) {
          // One alert per process until a call succeeds again would need a
          // success hook; once per process is the conservative floor.
          if (authAnnounced) return;
          authAnnounced = true;
          publish('ai:auth-required', { app: ev.app, error: ev.error }, { dedupeKey: 'ai-auth', summary: 'Claude is not authenticated — AI calls are failing' });
          return;
        }
        publish('ai:failed', { app: ev.app, model: ev.model || null, code: ev.code, error: String(ev.error || '').slice(0, 300) },
          { dedupeKey: `ai:${ev.app}`, summary: `AI call failed in ${ev.app}: ${String(ev.error || '').slice(0, 80)}`.slice(0, 120) });
      });
    },
    kinds: {
      // An app's fs.requestReadGrant (ai-read-grants.js stages it; never an
      // app's own proposal): the owner lets the app's AI calls read one root.
      'ai.readGrant': {
        // Only the owner's own surfaces; an app deciding as `app:<name>` is refused.
        approveFrom: (proposal, via) => (require('../peer-security').OWNER_SURFACES.has(via) ? null
          : `A read grant is approved only by the owner from the dashboard or Telegram, not via "${via}".`),
        identity: (p) => `ai-read-grant:${p.app}:${p.root}:${p.includesData === true}:${p.generation || 0}`,
        label: 'Let an app\'s AI read a directory',
        about: 'Lets the AI calls (ai.prompt) of one app read a directory outside its own: another app, or a path. Read only; .env, keys, certificates, secrets, .git/ and .data/ (unless ticked) stay refused. Revoke in the app\'s Access & limits.',
        pinNote: 'What an app\'s AI may read outside its own folder is the owner\'s decision — always human-approved.',
        ceiling: 'propose',
        defaultLevel: 'propose',
        validate: (p) => require('../ai-read-grants').validatePayload(p),
        describe: (p) => require('../ai-read-grants').describe(p),
        card: (p) => ({
          render: 'generic',
          icon: '📂',
          title: `Read access for "${p.app}"`,
          subtitle: p.targetApp ? `app ${p.targetApp}` : 'a directory',
          accent: null,
          fields: [
            { label: 'App asking', kind: 'text', value: String(p.app) },
            { label: 'Directory (read only)', kind: 'code', value: String(p.root) },
            ...(p.targetApp ? [{ label: 'Of app', kind: 'text', value: String(p.targetApp) }] : []),
            { label: 'Include .data/', kind: 'bool', value: p.includesData === true },
            { label: 'Reason', kind: 'text', value: String(p.reason || '—') },
          ],
          footer: 'Approving lets this app\'s AI calls read the directory (never write). .env, keys, certificates, secrets and .git/ stay refused. Revoke in the app\'s Access & limits.',
        }),
        execute: (p, proposal) => require('../ai-read-grants').add(p, proposal),
      },
      // The remedy the daily model review stages for a dead default; one kind
      // for text and media targets (model-defaults.js names them).
      'ai.setDefault': {
        identity: (p) => `ai-default:${p.target}:${p.model}:${p.voice || ''}`,
        label: 'Change an AI model default',
        about: 'Points one configured default — the platform model, a Horst role model, or the speech / transcription / image default — at another model (and voice).',
        pinNote: 'Which model runs, and what it costs, is the owner\'s choice — always human-confirmed.',
        ceiling: 'propose',
        defaultLevel: 'propose',
        validate(p) {
          const { req } = require('../horst-facet');
          const t = require('../model-defaults').targetOf(req(p, 'target'));
          const model = req(p, 'model');
          if (t.store === 'media') {
            const catalog = require('../media-catalog');
            const row = catalog.find(model, { method: t.method });
            if (!row) throw new Error(`unknown ${t.method} model "${model}"`);
            if (p.voice != null) {
              if (t.method !== 'ai.tts') throw new Error('voice applies to the speech default only');
              const offered = catalog.voicesFor(row) || [];
              if (!offered.some((v) => String(v.id).toLowerCase() === String(p.voice).toLowerCase())) throw new Error(`voice "${p.voice}" is not offered by ${model}`);
            }
          } else {
            if (p.voice != null) throw new Error('voice applies to the speech default only');
            if (require('../ai-service').textModelHealth(model).ok === false) throw new Error(`model "${model}" is not callable`);
          }
        },
        describe(p) {
          const t = require('../model-defaults').targetOf(p.target);
          return `${t.label} → ${p.model}${p.voice ? ` (voice ${p.voice})` : ''}`;
        },
        execute: (p) => require('../model-defaults').write(p.target, { model: p.model, voice: p.voice }),
      },
    },
  },
};
