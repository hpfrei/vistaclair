// Horst Map data — the graph the Map draws (horst-map.js renders it, horst-map-play.js
// animates it). Data only: loaded by the page as window.HorstMapData and by node
// (the drift guard platform/test/horst-map-guard.test.js, and agent/horst-trace.js,
// which resolves a tool or an executed kind to its node from the coverage fields).
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.HorstMapData = api;
})(typeof window !== "undefined" ? window : globalThis, function () {
  "use strict";
  // Panorama: the picture is far wider than any screen and scrolls horizontally
  // rather than being scaled down to illegibility. Five sections sit side by
  // side — the pipeline (the event lane on top, the chat lane under it, both
  // ending at the approval plane), what runs after a yes, the memory engine,
  // the ctx surface apps get, and the brains.
  const W = 5080;
  const H = 912;

  const SECTIONS = [
    { id: 'pipeline', label: 'Pipeline', x: 0 },
    { id: 'actions', label: 'After a yes', x: 1290 },
    { id: 'memory', label: 'Memory', x: 1840 },
    { id: 'apps', label: 'App surface', x: 3150 },
    { id: 'brains', label: 'Brains', x: 4200 },
  ];

  // Long-haul edges run along gutters beneath everything else so they never cut
  // through a box. One depth per edge whose horizontal spans overlap.
  const GUTTERS = [724, 736, 748, 760, 772, 784, 796, 808, 820, 832, 844, 856, 868, 880, 892];

  // --- graph ---------------------------------------------------------------
  // x/y/w/h are absolute svg units; `drill` is where a click goes.
  //
  // Coverage (the drift guard, platform/test/horst-map-guard.test.js, reads it):
  //   src   — the modules a box stands for (paths under platform/src/apps/)
  //   tools — Horst's chat tools that box draws (every tool of the
  //           __platform__ pack must be named by exactly one box)
  //   kinds — the governance kinds that end at that box once approved
  // NOT_ON_MAP below lists what is deliberately not drawn, with the reason.

  // The ctx surface, grouped the way an app author thinks about it. Five
  // columns of terminal boxes — nothing flows out of them; they are the edge of
  // the platform. Laid out by ctxGrid() so adding one is a one-line change.
  const CTX_COLUMNS = [
    { label: 'STORE', items: [
      ['ctx.dbQuery', 'own database'], ['ctx.settings', ''], ['ctx.files', ''],
      ['ctx.jobs', 'reload-resilient'], ['ctx.memory', '→ this map'], ['ctx.embed', '→ the embedder', { vec: true }],
    ] },
    { label: 'AI', items: [
      ['ctx.aiPrompt', ''], ['ctx.transcribe', ''], ['ctx.tts', ''],
      ['ctx.image', ''], ['ctx.translate', ''], ['ctx.webSearch', ''],
    ] },
    { label: 'WORLD', items: [
      ['ctx.route', '+ geocode · places'], ['ctx.music', ''], ['ctx.browser', ''],
      ['ctx.googleAuth', ''], ['ctx.emailAccounts', ''], ['ctx.identity', ''],
    ] },
    { label: 'COMMS', items: [
      ['ctx.email', ''], ['ctx.calendar', ''], ['ctx.telegram', ''],
      ['ctx.whatsapp', ''], ['ctx.sse', ''], ['ctx.notify', ''],
      ['ctx.todos', '→ the todo brain'],
    ] },
    { label: 'PLATFORM', items: [
      ['ctx.events', '→ the bus'], ['ctx.governance', '→ approvals'], ['ctx.horst', ''],
      ['ctx.registerTools', ''], ['ctx.tools', ''], ['ctx.broadcaster', ''],
    ] },
  ];

  const CTX_X = 3200;
  const CTX_Y = 200;
  const CTX_COL = 186;
  const CTX_ROW = 42;

  function ctxGrid() {
    const out = [];
    CTX_COLUMNS.forEach((col, ci) => {
      col.items.forEach(([id, sub, marks], ri) => {
        out.push({
          id, kind: 'ctx', label: id, sub: sub || null, marks: marks || null,
          x: CTX_X + ci * CTX_COL, y: CTX_Y + ri * CTX_ROW, w: 168, h: 32,
        });
      });
    });
    return out;
  }

  // The routines a 'run-action' rule can dispatch (RUN_ACTION_KINDS in
  // platform-horst.js), one compact row each.
  const ROUTINES = [
    ['triage', 'email triage', { accent: true, src: ['agent/horst-triage.js'] }],
    ['heartbeat', 'heartbeat'],
    ['briefing', 'briefing', { drill: { view: 'timeline', filter: { stream: 'journal' } } }],
    ['digest-refresh', 'digest refresh', { id: 'run:digest' }],
    ['model-review', 'model review', { src: ['agent/horst-model-review.js'] }],
    ['todo-nudge', 'todo nudge'],
    ['app-triage', 'app restart'],
    ['cron-retry', 'cron retry'],
    ['job-retry', 'job retry'],
    ['mail-reconnect', 'mail reconnect'],
  ];

  function routineRows() {
    return ROUTINES.map(([routine, label, more = {}], i) => ({
      id: more.id || `run:${routine}`, x: 762, y: 56 + i * 36, w: 138, h: 30,
      label, kind: 'routine', routine, ...more, ...(more.id ? { id: more.id } : {}),
    }));
  }

  // Every tool of Horst's __platform__ pack, by the box that draws it.
  const READ_TOOLS = [
    'email_search', 'email_get', 'email_contacts', 'email_attachment', 'email_rules', 'email_draft_reply',
    'calendar_list', 'calendar_calendars', 'calendar_freebusy',
    'apps_list', 'app_status', 'app_log', 'sites_status', 'analytics_query',
    'cron_list', 'jobs_list', 'tasks_list', 'db_status', 'state_get', 'settings_get', 'file_list', 'file_stat',
    'events_history', 'identity_accounts', 'capabilities_list', 'telegram_status', 'whatsapp_status',
    'proposals_list', 'spend_status', 'sysmon_get', 'fleet_status', 'fleet_data_transfers', 'fleet_remote_jobs',
    'config_list', 'config_get', 'media_models', 'mcp_sessions_list',
  ];
  const MEDIA_TOOLS = [
    'image_generate', 'speech_generate', 'sound_generate', 'music_generate', 'audio_transcribe',
    'maps_route', 'maps_geocode', 'maps_places', 'page_render',
  ];

  // The kinds whose executor is an engine call that returns (mail, calendar,
  // todos, apps, sites, the fleet, config …): they end at "Executed".
  const EXECUTED_KINDS = [
    'email.send', 'email.modify', 'email.rule.add', 'email.rule.remove', 'email.folder.create', 'email.tags.set',
    'email.sync.reconnect', 'google.auth.reconnect',
    'calendar.create', 'calendar.update', 'calendar.move', 'calendar.invite', 'calendar.delete',
    'todo.create', 'todo.update', 'telegram.send', 'whatsapp.send',
    'spawn.kill', 'spawn.restart', 'cron.set', 'cron.retry', 'job.cancel', 'job.retry',
    'ai.readGrant', 'ai.setDefault', 'config.set',
    'app.restart', 'app.start', 'app.stop', 'app.create', 'app.delete', 'app.rename', 'app.setConfig',
    'site.restart', 'site.start', 'site.stop', 'server.restart',
    'app.publish', 'app.data_publish', 'app.remote_call', 'app.remote_job', 'app.rollback',
    'peer.keys.sync', 'peer.restart',
  ];

  const NODES = [
    // --- the event lane ------------------------------------------------------
    { id: 'src:timer', x: 70, y: 90, w: 150, h: 52, label: 'Timers', icon: '⏱', kind: 'source', sub: 'heartbeat · briefing', drill: { view: 'timeline', filter: { source: 'timer' } } },
    { id: 'src:email', x: 70, y: 158, w: 150, h: 52, label: 'Mail', icon: '✉', kind: 'source', sub: 'new mail arrives', trust: 'untrusted', drill: { view: 'timeline', filter: { source: 'email' } } },
    { id: 'src:app', x: 70, y: 226, w: 150, h: 52, label: 'Apps', icon: '▣', kind: 'source', sub: 'start · stop · crash', drill: { view: 'timeline', filter: { source: 'app' } } },
    { id: 'src:tools', x: 70, y: 294, w: 150, h: 52, label: 'Tools', icon: '🔧', kind: 'source', sub: 'capabilities changed', drill: { view: 'timeline', filter: { source: 'tools' } } },
    { id: 'src:webhook', x: 70, y: 362, w: 150, h: 52, label: 'Webhooks', icon: '🌐', kind: 'source', sub: 'inbound hooks', drill: { view: 'timeline', filter: { source: 'webhook' } } },

    // the router
    { id: 'bus', x: 300, y: 158, w: 158, h: 188, label: 'The bus', icon: '◉', kind: 'router', sub: 'one policy per app × kind', drill: { view: 'triggers' }, src: ['agent/horst-events.js'] },

    // policy branches
    { id: 'pol:ignore', x: 540, y: 62, w: 178, h: 46, label: 'Ignore it', icon: '✕', kind: 'policy', policy: 'ignore', drill: { view: 'timeline', filter: { policy: 'ignore' } } },
    { id: 'pol:agenda', x: 540, y: 124, w: 178, h: 46, label: 'Just note it', icon: '▪', kind: 'policy', policy: 'agenda', drill: { view: 'timeline', filter: { policy: 'agenda' } } },
    { id: 'pol:notify', x: 540, y: 186, w: 178, h: 46, label: 'Ping me', icon: '🔔', kind: 'policy', policy: 'notify', drill: { view: 'timeline', filter: { policy: 'notify' } } },
    { id: 'pol:run', x: 540, y: 248, w: 178, h: 46, label: 'Run the routine', icon: '⚙', kind: 'policy', policy: 'run-action', drill: { view: 'timeline', filter: { policy: 'run-action' } } },

    // what the routines actually are
    ...routineRows(),

    // directives steer everything
    { id: 'directives', x: 500, y: 376, w: 160, h: 46, label: 'Directives', icon: '⚖', kind: 'law', sub: 'injected everywhere', drill: { view: 'directives' } },

    // --- the chat lane: it bypasses the bus entirely --------------------------
    { id: 'in:ui', x: 70, y: 440, w: 150, h: 44, label: 'Horst tab', icon: '💬', kind: 'input', sub: 'you, typing', drill: { view: 'chat' } },
    { id: 'in:app', x: 70, y: 492, w: 150, h: 44, label: 'ctx.horst.chat', icon: '▣', kind: 'input', sub: 'an app asks' },
    { id: 'in:telegram', x: 70, y: 560, w: 150, h: 52, label: 'Control chat', icon: '✈', kind: 'input', sub: 'text · voice · files' },
    { id: 'tg:router', x: 260, y: 560, w: 170, h: 52, label: 'Telegram router', icon: '⑂', kind: 'router', sub: 'job reply · else Horst', src: ['platform-telegram.js'] },
    { id: 'tg:media', x: 260, y: 636, w: 170, h: 52, label: 'Voice & files', icon: '🎙', kind: 'engine', sub: 'transcribe · file · attach' },
    { id: 'prompt', x: 480, y: 440, w: 180, h: 46, label: 'System prompt', icon: '⊳', kind: 'engine', sub: 'persona · kinds · briefs' },
    { id: 'chat', x: 480, y: 506, w: 180, h: 76, label: 'Horst’s turn', icon: '💬', kind: 'deep', sub: 'runChat · one model call', drill: { view: 'chat' }, src: ['platform-horst.js'] },
    { id: 'parse', x: 710, y: 440, w: 160, h: 46, label: 'Marker parser', icon: '⟨⟩', kind: 'engine', sub: 'propose · remember · todo' },
    { id: 't:read', x: 710, y: 494, w: 160, h: 46, label: 'Read tools', icon: '🔎', kind: 'tool', sub: 'mail · apps · app tools · web', tools: READ_TOOLS },
    { id: 't:media', x: 710, y: 548, w: 160, h: 46, label: 'Direct tools', icon: '🎨', kind: 'tool', sub: 'image · speech · maps · …', tools: MEDIA_TOOLS },
    { id: 't:jobs', x: 710, y: 602, w: 160, h: 46, label: 'Long app tools', icon: '⏳', kind: 'tool', sub: 'staged as a card', tools: ['horst_job_status', 'horst_job_cancel', 'horst_job_reply'] },
    { id: 't:call', x: 710, y: 656, w: 160, h: 46, label: 'platform_call', icon: '⚡', kind: 'tool', sub: 'video · music · models', tools: ['platform_call'] },
    { id: 'quote', x: 910, y: 656, w: 140, h: 46, label: 'Quote & taint', icon: '$', kind: 'gate', sub: 'run, or a card', src: ['agent/horst-call.js'] },

    // the approval plane
    { id: 'approvals', x: 1100, y: 300, w: 158, h: 62, label: 'Approvals', icon: '🛡', kind: 'gate', sub: 'frozen payloads', drill: { view: 'approvals' }, src: ['governance/horst-governance.js', 'governance/horst-prior-action.js', 'governance/horst-identity.js', 'governance/horst-cards.js'] },
    { id: 'you', x: 1100, y: 400, w: 158, h: 52, label: 'You decide', icon: '👤', kind: 'owner', drill: { view: 'approvals' } },
    { id: 'done', x: 1100, y: 476, w: 158, h: 46, label: 'Executed', icon: '✅', kind: 'done', kinds: EXECUTED_KINDS },

    // --- after a yes: what runs on, and how it comes back to you --------------
    { id: 'run:reminders', x: 1320, y: 120, w: 170, h: 46, label: 'Event reminders', icon: '⏰', kind: 'routine', sub: 'every minute', src: ['agent/horst-reminders.js'] },
    { id: 'tg:out', x: 1550, y: 200, w: 186, h: 52, label: 'Telegram out', icon: '✈', kind: 'api', sub: 'one message, edited' },
    { id: 'hjobs', x: 1320, y: 380, w: 170, h: 52, label: 'Horst jobs', icon: '⏳', kind: 'engine', sub: 'progress · questions', src: ['agent/horst-jobs.js', 'app-tool-jobs.js'], kinds: ['app.tool.job', 'platform.call'] },
    { id: 'deliveries', x: 1320, y: 470, w: 170, h: 52, label: 'Deliveries', icon: '📁', kind: 'store', sub: 'Vista › Files', src: ['agent/horst-deliveries.js'] },
    { id: 'session', x: 1320, y: 580, w: 170, h: 52, label: 'Agent session', icon: '🤖', kind: 'deep', sub: 'session.launch', src: ['session-launch.js'], kinds: ['session.launch', 'peer.session.launch'] },
    { id: 'middleman', x: 1550, y: 580, w: 186, h: 52, label: 'Voice middleman', icon: '🗣', kind: 'engine', sub: 'heard → decide → send' },
    { id: 'miniapp', x: 1550, y: 660, w: 186, h: 52, label: 'Mini App', icon: '📱', kind: 'input', sub: 'hub · presence · voice', src: ['tg-hub.js', 'tg-voice-transport.js'] },

    // --- the memory engine -------------------------------------------------
    // Column A is the write path (top-down), column B the store, then the read
    // path runs left-to-right across the top. Laid out so no edge crosses a box.
    { id: 'mem:obs', x: 1880, y: 96, w: 180, h: 56, label: 'Observations', icon: '▦', kind: 'store', sub: 'raw · append-only', drill: { view: 'brain', filter: { tab: 'memory' } } },
    { id: 'mem:consolidate', x: 1880, y: 232, w: 180, h: 64, label: 'Consolidator', icon: '⚗', kind: 'engine', sub: 'extract → reconcile', marks: { vec: true } },
    { id: 'embed', x: 1880, y: 470, w: 180, h: 64, label: 'The embedder', icon: '⌗', kind: 'engine', sub: 'tokenize → 384-d vector', marks: { tok: true } },
    { id: 'mem:facts', x: 2150, y: 170, w: 190, h: 64, label: 'Facts & entities', icon: '◈', kind: 'store', sub: 'deduped · tiered · versioned', drill: { view: 'brain', filter: { tab: 'memory' } } },
    { id: 'mem:sources', x: 2150, y: 270, w: 190, h: 46, label: 'Provenance ledger', icon: '⛓', kind: 'store' },
    { id: 'mem:recall', x: 2440, y: 92, w: 182, h: 56, label: 'recall(query)', icon: '🔎', kind: 'engine', sub: 'no model on this path' },
    { id: 'mem:maint', x: 2440, y: 340, w: 190, h: 64, label: 'Self-tending', icon: '♻', kind: 'engine', sub: 'retain · compact · archive', marks: { vec: true } },
    { id: 'mem:vec', x: 2700, y: 58, w: 182, h: 54, label: 'Vector ANN', kind: 'search', sub: 'cosine over VECTOR(384)', marks: { vec: true } },
    { id: 'mem:ft', x: 2700, y: 134, w: 182, h: 54, label: 'FULLTEXT', kind: 'search', sub: 'exact + rare tokens' },
    { id: 'mem:rrf', x: 2950, y: 88, w: 182, h: 56, label: 'Fuse by rank', kind: 'search', sub: 'RRF · K=60' },

    // --- what apps get: ctx.* ----------------------------------------------
    { id: 'ctx', x: 3200, y: 84, w: 230, h: 64, label: 'ctx', icon: '🧩', kind: 'api', sub: 'handed to every app' },

    ...ctxGrid(),

    // --- the brains -------------------------------------------------------
    // One registry, uniform anatomy per brain (intake → index → bounded push
    // taster → pull tools → maintenance). The hub spans the grid; every brain
    // feeds it vertically, and its two outputs are the ONLY ways brain content
    // reaches a model: a fixed-budget taster into every prompt, and read-only
    // pull tools inside tool-enabled sessions.
    { id: 'brain:hub', x: 4260, y: 100, w: 470, h: 58, label: 'Brain registry', icon: '🧠', kind: 'engine', sub: 'fixed-budget push · unbounded-index pull', drill: { view: 'brain' }, src: ['agent/horst-brain.js'] },
    { id: 'brain:taster', x: 4800, y: 66, w: 236, h: 52, label: 'Push taster', icon: '▤', kind: 'api', sub: '≤1.6KB · every prompt' },
    { id: 'brain:tools', x: 4800, y: 148, w: 236, h: 52, label: 'Pull tools', icon: '🔧', kind: 'api', sub: 'memory_search · todo_list · …', tools: ['memory_search', 'todo_list', 'decision_stats', 'mission_list', 'mission_get', 'artifact_search', 'artifact_get'] },

    { id: 'brain:constitutional', x: 4260, y: 224, w: 220, h: 52, label: 'Constitutional', icon: '⚖', kind: 'store', sub: 'genome · directives', drill: { view: 'directives' } },
    { id: 'brain:goal', x: 4260, y: 296, w: 220, h: 52, label: 'Missions', icon: '🎯', kind: 'store', sub: 'goal brain · reviewed weekly', drill: { view: 'directives' }, src: ['agent/horst-missions.js'], kinds: ['mission.create'] },
    { id: 'brain:prospective', x: 4260, y: 368, w: 220, h: 52, label: 'Todos', icon: '☑', kind: 'store', sub: 'due · recurrence · reply-watch', drill: { view: 'todos' } },
    { id: 'brain:semantic', x: 4510, y: 224, w: 220, h: 52, label: 'Semantic', icon: '◈', kind: 'store', sub: 'facts · entities → Memory section', drill: { view: 'brain', filter: { tab: 'memory' } } },
    { id: 'brain:artifacts', x: 4510, y: 296, w: 220, h: 52, label: 'Artifacts', icon: '🗄', kind: 'store', sub: 'receipts · bills · contracts', drill: { view: 'brain', filter: { tab: 'artifacts' } }, src: ['agent/horst-artifacts.js'] },
    { id: 'brain:preference', x: 4510, y: 368, w: 220, h: 52, label: 'Decision ledger', icon: '⚖', kind: 'store', sub: 'approve · deny · edit diffs', drill: { view: 'brain', filter: { tab: 'decisions' } }, src: ['governance/horst-decisions.js'] },
    { id: 'brain:episodic', x: 4510, y: 440, w: 220, h: 52, label: 'Episodic', icon: '▪', kind: 'store', sub: 'agenda · journal · audit', drill: { view: 'timeline' } },
  ];

  // Deliberately not drawn as a box of its own — each with the reason. The
  // drift guard accepts a module or tool listed here instead of on a box.
  const NOT_ON_MAP = {
    'agent/horst-settings.js': 'a settings file every box reads — no behaviour of its own to draw',
    'agent/horst-trace.js': 'the live feed of this map itself: it is what makes every box light up',
  };

  // An approved kind that hands over to a box after "Executed" (the live feed
  // sends the signal on along that edge).
  const AFTER_EXECUTE = {
    'app.tool.job': 'hjobs', 'platform.call': 'hjobs',
    'session.launch': 'session', 'peer.session.launch': 'session',
  };

  // from → to, with an optional label and a policy/routine key for counts.
  // gutter: a long-haul route under everything; vert: same column; back: from
  // the left face to the right face of a box behind it; bidir: signals travel
  // both ways (a hop to → from plays the line in reverse).
  const G = GUTTERS;
  const EDGES = [
    { from: 'src:timer', to: 'bus' },
    { from: 'src:email', to: 'bus', trust: 'untrusted' },
    { from: 'src:app', to: 'bus' },
    { from: 'src:tools', to: 'bus' },
    { from: 'src:webhook', to: 'bus' },

    { from: 'bus', to: 'pol:ignore', policy: 'ignore' },
    { from: 'bus', to: 'pol:agenda', policy: 'agenda' },
    { from: 'bus', to: 'pol:notify', policy: 'notify' },
    { from: 'bus', to: 'pol:run', policy: 'run-action' },

    ...ROUTINES.map(([routine, , more = {}]) => ({ from: 'pol:run', to: more.id || `run:${routine}`, routine })),

    { from: 'run:triage', to: 'approvals', trust: 'untrusted' },
    { from: 'run:heartbeat', to: 'approvals' },
    { from: 'run:model-review', to: 'approvals' },
    { from: 'run:app-triage', to: 'approvals' },
    { from: 'run:cron-retry', to: 'approvals' },
    { from: 'run:job-retry', to: 'approvals' },
    { from: 'run:mail-reconnect', to: 'approvals' },
    { from: 'run:todo-nudge', to: 'tg:out' },
    { from: 'approvals', to: 'you', vert: true },
    { from: 'you', to: 'done', vert: true },
    { from: 'approvals', to: 'tg:out' },

    { from: 'directives', to: 'bus', law: true, back: true },
    { from: 'directives', to: 'prompt', law: true, vert: true },

    // --- the chat lane -------------------------------------------------------
    { from: 'in:ui', to: 'chat' },
    { from: 'in:app', to: 'chat' },
    { from: 'in:telegram', to: 'tg:router' },
    { from: 'tg:router', to: 'chat' },
    { from: 'tg:router', to: 'tg:media', vert: true },
    { from: 'tg:media', to: 'chat' },
    { from: 'tg:router', to: 'hjobs', gutter: { y: G[2], exitX: 445, riseX: 1310, side: 'left', entryDy: 12 } },
    { from: 'prompt', to: 'chat', vert: true },
    { from: 'chat', to: 'parse' },
    { from: 'chat', to: 't:read' },
    { from: 'chat', to: 't:media' },
    { from: 'chat', to: 't:jobs' },
    { from: 'chat', to: 't:call' },
    { from: 'parse', to: 'approvals' },
    { from: 'parse', to: 'directives', back: true },
    { from: 't:jobs', to: 'approvals' },
    { from: 't:call', to: 'quote' },
    { from: 'quote', to: 'approvals' },
    { from: 'quote', to: 'hjobs', gutter: { y: G[1], riseX: 1300, side: 'left', entryDy: -10 } },
    { from: 'chat', to: 'deliveries', gutter: { y: G[0], dropX: 540, riseX: 1290, side: 'left' } },
    { from: 'chat', to: 'tg:out', gutter: { y: G[14], dropX: 600, riseX: 1532, side: 'left', entryDy: 12 } },

    // --- after a yes -----------------------------------------------------------
    { from: 'done', to: 'hjobs' },
    { from: 'done', to: 'session' },
    { from: 'hjobs', to: 'deliveries', vert: true },
    { from: 'hjobs', to: 'tg:out' },
    { from: 'hjobs', to: 'chat', gutter: { y: G[3], exitX: 1515, riseX: 685, side: 'right', entryDy: 12 } },
    { from: 'deliveries', to: 'tg:out' },
    { from: 'session', to: 'tg:out' },
    { from: 'run:reminders', to: 'tg:out' },
    { from: 'session', to: 'middleman', bidir: true },
    { from: 'miniapp', to: 'middleman', vert: true, bidir: true },

    // --- memory: the write path, the store, the read path ------------------
    { from: 'run:triage', to: 'mem:obs', trust: 'untrusted' },
    { from: 'parse', to: 'mem:obs', gutter: { y: G[4], exitX: 880, riseX: 1820, side: 'left', entryDy: -14 } },
    { from: 'mem:obs', to: 'mem:consolidate', vert: true },
    { from: 'embed', to: 'mem:consolidate', vert: true, feed: true },
    { from: 'mem:consolidate', to: 'mem:facts' },
    { from: 'mem:consolidate', to: 'mem:sources' },
    { from: 'mem:obs', to: 'mem:recall' },
    { from: 'mem:facts', to: 'mem:recall' },
    { from: 'mem:facts', to: 'mem:maint' },
    { from: 'embed', to: 'mem:recall', feed: true, gutter: { y: G[4], riseX: 2410, side: 'left', entryDy: -16 } },
    { from: 'mem:recall', to: 'mem:vec' },
    { from: 'mem:recall', to: 'mem:ft' },
    { from: 'mem:vec', to: 'mem:rrf' },
    { from: 'mem:ft', to: 'mem:rrf' },

    // --- ctx surfaces that reach a plane already on this map ---------------
    // exitX takes the line clear of the grid before it drops, so it never runs
    // down through the boxes below its own row.
    { from: 'ctx.events', to: 'src:app', reach: true, gutter: { y: G[5], exitX: 4136, riseX: 250, side: 'right' } },
    { from: 'ctx.governance', to: 'approvals', reach: true, gutter: { y: G[6], exitX: 4154, riseX: 1270, side: 'right' } },
    { from: 'ctx.memory', to: 'mem:obs', reach: true, gutter: { y: G[7], exitX: 3180, riseX: 1840, side: 'left', entryDy: 14 } },
    { from: 'ctx.embed', to: 'embed', reach: true, gutter: { y: G[8], exitX: 3152, riseX: 1930, side: 'bottom' } },

    // --- brains: every brain feeds the registry; two outputs reach models ---
    { from: 'brain:constitutional', to: 'brain:hub', vert: true },
    { from: 'brain:goal', to: 'brain:hub', vert: true },
    { from: 'brain:prospective', to: 'brain:hub', vert: true },
    { from: 'brain:semantic', to: 'brain:hub', vert: true },
    { from: 'brain:artifacts', to: 'brain:hub', vert: true },
    { from: 'brain:preference', to: 'brain:hub', vert: true },
    { from: 'brain:episodic', to: 'brain:hub', vert: true },
    { from: 'brain:hub', to: 'brain:taster' },
    { from: 'brain:hub', to: 'brain:tools' },
    // The two ways brain content reaches a model — into the system prompt
    // (push) and into the turn's tool belt (pull). The same taster feeds
    // triage/briefing prompts; drawn once, to chat, to keep the line count honest.
    { from: 'brain:taster', to: 'prompt', reach: true, gutter: { y: G[11], exitX: 4790, riseX: 456, side: 'left' } },
    { from: 'brain:tools', to: 'chat', reach: true, gutter: { y: G[10], exitX: 4766, riseX: 468, side: 'left', entryDy: 12 } },
    // The semantic brain IS the memory engine drawn in the Memory section.
    { from: 'brain:semantic', to: 'mem:facts', reach: true, gutter: { y: G[9], exitX: 4225, riseX: 2370, side: 'right' } },
    // Markers that write a brain: a todo at once, a mission as pending.
    { from: 'parse', to: 'brain:prospective', gutter: { y: G[12], exitX: 888, riseX: 4300, side: 'bottom' } },
    { from: 'parse', to: 'brain:goal', gutter: { y: G[13], exitX: 896, riseX: 4245, side: 'left' } },
  ];

  // --- hover copy ----------------------------------------------------------
  // The picture shows the shape; these explain the mechanism. Kept out of the
  // graph spec above so the prose stays editable in one block and the layout
  // rows stay readable. Inline markup: `code` and **bold**.

  // What each box actually is.
  const NODE_INFO = {
    miniapp: 'The Telegram Mini App `/pro/tg-session`: the sessions hub, presence (while a page is open, Telegram stays silent about sessions), and the voice client — microphone in, speech out. Also the launch view where a `session.launch` card is approved with one tap. The dashboard\'s 🎧 panel, the other voice client, is drawn here too.',
    middleman: 'A fast model between your voice and ONE agent session (`src/voice/`, core): your words are heard, then sent on, answered, or held for a clarifying question; the session\'s output and questions come back spoken. Only an utterance may make it act; a session\'s text can only make it speak.',
    session: '`session.launch` approved: the app\'s standard change session starts as an Agent SDK session, and your request goes to the voice middleman in text mode first. A `peer.session.launch` starts one on a fleet peer. The session works on its own; it reaches you through the middleman and the Mini App.',
    deliveries: 'The ledger of files handed to you (`.horst/deliveries.json`): one batch per turn or job, each artifact pinned until you remove it. Read in Vista › Files and the Horst tab; on Telegram one message per batch.',
    hjobs: 'Long-running tool jobs on the Horst route (`app-tool-jobs.js` + `agent/horst-jobs.js`): an approved `app.tool.job`, or a `platform_call` batch with a job member. Code from here on, no model: "▶ Started", progress and questions to the chat, the outcome and its files back into the originating conversation.',
    'tg:out': 'Everything Horst sends to the control chat: approval cards, nudges, reminders, a job\'s progress (one message edited in place) and its questions (force-reply), a delivery (ONE message with an Open-in-Vista button), and an agent session\'s question or finish — the latter only while no Mini App page is open.',
    'run:reminders': 'Its own cron, every minute, off the bus: one Telegram message per timed calendar event entering the lead window, edited in place as it starts, moves, ends or is cancelled. Acts directly on a standing owner setting (`horst.notify`).',
    quote: 'Code, not the model: missing fields → `E_INCOMPLETE` with the options, then the server\'s own quote. Unpriced, above $0.50 with the last 15 minutes of this conversation, or tainted and not free → ONE `platform.call` card. Otherwise it runs now — quick calls inside the turn, a job as a Horst job.',
    't:call': '`platform_call` — a platform method the way apps call it (video, pictures, speech, music, a text model). The lane decides what is callable; every asked field must come from you.',
    't:jobs': 'A job tool of an app (it runs for minutes) is never started from a turn: it is staged as `app.tool.job` with its plan, and the turn ends at once. `horst_job_status` / `_cancel` / `_reply` act on running ones.',
    't:media': 'Tools that produce but never act outward: pictures, speech, sound, music, transcripts, maps and page renders run at once, metered, no card. Their files ride on the reply and are kept as deliveries.',
    't:read': 'The read-only facet tools of every capability (mail, calendar, apps, logs, cron, spend, fleet, config …), the brains\' pull tools aside, plus every installed app\'s own tools and WebSearch / WebFetch. What a third party wrote — mail, an app\'s output, the web — **taints** the conversation for the next 24 messages.',
    parse: '`extractMarkers` reads the reply, never trusting it: `<horst-propose>` → a proposal validated against its kind (a `session.launch` request is your own words, never the model\'s), `<horst-remember>` / `<horst-forget>` / `<horst-supersede>` → memory, `<horst-todo>` → a todo at once with undo, `<horst-mission>` and `<horst-directive>` → pending, one click to confirm.',
    prompt: '`buildSystemPrompt`: the genome, the persona with its marker grammar and every registered kind, the date and platform snapshot, the active directives verbatim, the capability briefs (`PLATFORM CAPABILITIES`) and the brains\' push taster. Built fresh for every turn.',
    'tg:media': 'Voice, audio and video notes are transcribed first (the turn is marked spoken and the reply comes back as speech too). A photo or document up to 20 MB is stored as an artifact, described and filed into the Artifacts brain, and named in the turn as `[attached: vc-artifact://…]` — untrusted data that taints the conversation. A filed document of an unknown type stages `config.set` on `horst.docTypes`.',
    'tg:router': 'Every inbound message of the control chat is routed by code, never by a model: a reply to a long-running job\'s question goes to that job (`answerJobQuestion`), a command or button to its handler, a voice note or file to the media step below, and everything else to Horst. The chat binds no session — agent sessions are used in the Mini App.',
    'in:telegram': 'The platform control bot\'s claimed chat — Horst\'s chat on the phone. Text, voice notes, photos and documents arrive here; only the owner\'s chat is heard.',
    'in:app': '`ctx.horst.chat` — an app routing a conversation through Horst, one conversation per app and channel. Such a turn may read and answer, but it is refused long-running jobs, `platform_call` and `session.launch`: those are the owner\'s alone.',
    'in:ui': 'The chat in this tab: text only. The turn runs server-side, so a reload never loses it; the reply arrives over the dashboard socket.',
    'run:mail-reconnect': '`email:sync:failed`: stages `email.sync.reconnect` for the account whose sync broke.',
    'run:job-retry': '`job:failed`: stages `job.retry`, only when the failed job can actually be re-run (closures from before a restart are gone).',
    'run:cron-retry': '`cron:failed`: stages `cron.retry` for that job, at the kind\'s dial. One pending card per failing job.',
    'run:app-triage': '`app:crashloop` — ten attributed failures in a minute. One agenda note plus an `app.restart` proposal at its dial; a pending twin collapses, so a loop never stacks cards.',
    'run:todo-nudge': '`todo:due` from the tasks engine: a nudge in the control chat with Done / Snooze buttons. Nothing is decided for you.',
    'run:model-review': '`timer:model-review`, daily. Probes the health of every configured default model; a dead or failing default raises an alert and stages `ai.setDefault` with a working replacement. It generates nothing itself (`agent/horst-model-review.js`).',
    'src:timer': 'Cron jobs live inside Horst: the heartbeat, the 07:00 briefing and the daily model review publish `timer:heartbeat`, `timer:briefing` and `timer:model-review` onto the bus. The heartbeat is also the safety net: it sweeps mail no `email:new` event covered and runs any mission review that has come due. Event reminders run on their own minute cron and never touch the bus (far right).',
    'src:email': 'Every message the email engine syncs raises `email:new`, tagged **untrusted**. Its contents are quoted to Horst as data, never as instructions. Sender rules run in the engine before the event fires, so filtered mail never reaches here at all.',
    'src:app': 'Installed apps report their own lifecycle — `app:started`, `app:stopped`, `app:failed` — plus the platform\'s attributed failure senses: `app:error` (an app\'s code threw in a Telegram/job/tool/route handler, counted per app by the app guard) and `app:crashloop` (ten failures in a minute → Horst files a restart proposal). Capability modules add their own senses to this catalog (`cron:failed`, `job:failed`, `ai:failed`, `db:down`, `sysmon:pressure`, …). Apps can publish kinds of their own with `ctx.events.emit()`. A kind nobody declared is auto-registered on first emission and is **agenda-only** until you promote it, so a new app can never surprise you.',
    'src:tools': '`tools:updated` fires whenever the installed tool set changes: an app added or removed, or a change session registering a new tool. It is what keeps Horst\'s capability digest current without a server restart.',
    'src:webhook': '`POST /pro/horst/api/hook/<name>` turns any outside call into an event. It sits behind owner auth like the rest of the API, so today it is reachable from your own session but not yet from an external service.',
    bus: 'One rule per app × kind, and every signal is routed down exactly one of the four branches to the right. Envelopes arrive structured — source, app, kind, summary, payload, trust — so routing never has to read the payload, and **no model is consulted here at all**: the rule is the decision. Guardrails run first: a 16 KB payload cap with a truncation marker, per-app rate limits, and storm collapse that folds a flood of one kind into a single digest event.',
    'pol:ignore': 'Recorded in the audit ring and nothing else. For kinds that are noisy and never actionable. There is no fifth branch that hands an event to Horst to think about on his own: everything he does starts from a routine, from the mail he triages, or from you in chat — and lands as a proposal you decide on.',
    'pol:agenda': 'One line on your Timeline. Horst does not act. This is also the default every newly discovered event kind gets until you promote it.',
    'pol:notify': 'A Telegram push to you, and nothing more. The decision stays entirely yours.',
    'pol:run': 'Runs the one built-in routine wired to that event kind. No model is consulted, nothing is judged — it is deterministic and immediate. Ten kinds have a routine bound (the column to the right); for the rest this option is hidden in Triggers rather than quietly doing nothing.',
    'run:heartbeat': 'The recurring tick. Sweeps mail that no event covered, runs any mission review that has come due, and keeps the agenda current. Skipped entirely while the kill switch is on. It calls no model of its own — the sweep it starts is where that happens, over on **email triage**.',
    'run:briefing': 'The 07:00 summary — agenda, pending approvals, what happened overnight — written to the journal and shown in the Horst tab and the Mini App. It is NOT pushed to the Telegram chat; apps read it through `ctx.horst.briefing()`.',
    'run:triage': 'The one email classifier on the platform. Categorises new mail, scores importance and spam, reads attachments, mines contacts and facts into shared memory, and stages reply drafts and detected calendar events as approvals. It never sends anything itself.',
    'run:digest': 'Rebuilds the capability digest — every tool, engine, event kind and APP.md on the box — so Horst plans against what is actually installed right now rather than what was there at boot. No model runs: it reads files and drops the cache.',
    chat: 'One turn of Horst: the conversation so far plus your message, sent with the system prompt to one model call that may use tools. It touches no bus rule and no policy. Whatever he wants to *do* comes out as a marker or a tool call that lands on the approval plane; only reads, direct media tools and cheap platform calls run at once.',
    approvals: 'The single approval plane for the whole platform — Horst\'s proposals and every app\'s. What you see is the exact payload frozen and validated when the proposal was created, not a summary regenerated later. Sending mail and changing Horst\'s own code are pinned here permanently and cannot be dialled up to automatic.',
    you: 'Approve or deny — in this panel, in the Mini App, or straight from the Telegram card. Denials are recorded with the same weight as approvals.',
    done: 'The stored payload is handed to the executor registered for its kind and run verbatim. The result goes back to the audit log and to whichever surface raised it.',
    directives: 'Your standing orders, pasted verbatim into every prompt Horst runs — never left to semantic recall. Above them sits the genome: ten rules Horst cannot be told to break. A directive that would violate one is refused outright, with the gene cited.',

    // --- memory ------------------------------------------------------------
    'mem:obs': 'The intake, and deliberately the dumbest part of the system: `remember()` is one INSERT and returns in microseconds. Nothing is parsed, embedded or judged at write time — all of that happens later, off the caller\'s critical path. Writing the same thing twice is free: a natural key derived from the source (message id, event id, session turn) makes re-mining an email a no-op.',
    'mem:consolidate': 'The pass that turns raw observations into knowledge, every 10 minutes by default and idle-gated — with nothing waiting it does one cheap guard query and stops. It then tries hard *not* to spend a model call: an identical observation already consolidated, or a live fact of the same app and scope within **0.05 cosine** carrying the same numbers, is marked done and the existing fact merely reinforced. That guard is what ended the 2026-08 echo loop. What survives goes to a model for extraction, then straight into reconciliation. Horst\'s kill switch pauses this pass too.',
    embed: 'The one place in the entire platform where text is actually tokenized. `multilingual-e5-small` (100+ languages) runs in-process through transformers.js and returns a **384-dimension** vector, mean-pooled and L2-normalized so cosine distance is just a dot product — swapped from English-only bge (2026-08) so a German query lands next to an English fact. Asymmetric by design: searches embed as `query:`, stored content as `passage:`. One lazily-loaded singleton for the whole process, versioned so a model change tells `ctx.embed` apps to re-embed; a boot-time migration re-embedded the whole store once. Inputs are capped at 8000 characters and batched 256 at a time.',
    'mem:facts': 'The recall surface: `memory_facts` and `memory_entities`. Each fact is subject · predicate · value with its own embedding, an importance score, a reinforcement count and a tier. **Long** is never forgotten: durable records (contracts, bills, payments, project decisions — anything from a filed document or said by the owner) start there, and short facts are promoted once re-observed or looked up enough times, or scored high enough. Time-bound facts carry an expiry and drop out of recall when it passes. Nothing is truly deleted: superseding stamps `valid_to` and links the old row to the new one, so the history stays walkable.',
    'mem:sources': '`memory_sources`, append-only and never edited — one row for every decision the consolidator made: **insert**, **reinforce**, **supersede**, **merge**. Each carries which app it came from, the source reference and a confidence. This is what lets a recalled fact answer *where did you get that*. Compaction appends here too when it folds duplicates.',
    'mem:maint': 'Three SQL-only passes on their own schedules, each behind a guard query so an idle system does nothing at all. **Retention**, nightly: expired time-bound facts are retired, often-reinforced short facts are promoted to long, and short facts that were minor from the start and never came up again are soft-pruned — the long tier is never touched. **Compaction**, weekly and only once enough new facts have landed: near-duplicates *within the same app and scope* carrying the same numbers are folded into the oldest row, counts summed, the merge recorded in the ledger. **Archival**, monthly: ledger rows whose lineage is no longer current roll off into an archive table. All three stop while Horst is paused, like the consolidator.',
    'mem:recall': 'The read path, and there is no model on it. Two independent searches run over the current, unexpired facts and are fused, long-tier facts winning ties; un-consolidated observations are unioned in so something not yet consolidated is never invisible. Reading is not using: only a deliberate lookup (Horst\'s `memory_search`) reinforces what it found. Every read is scope-filtered — shared and global for everyone, private only for the app that wrote it. Passing `distill: true` adds the one optional model call, to phrase an answer from those facts and nothing else.',
    'mem:vec': '`VEC_DISTANCE_COSINE` over a MariaDB `VECTOR(384)` column — semantic matching, so *what does the landlord charge* finds a fact about rent. If the embedder is cold or unavailable this path simply returns nothing and recall carries on with the other one.',
    'mem:ft': '`MATCH … AGAINST` in natural-language mode — the path that catches the exact, rare tokens a 384-dimension vector blurs away: an invoice number, a surname, a street. It is the reason recall is not vector-only.',
    'mem:rrf': 'Reciprocal-rank fusion: a result scores 1/(60 + its rank) in whichever list it appeared in, and anything found by **both** paths is multiplied by 1.25. Rank, never raw score — a cosine distance and a FULLTEXT relevance score are not comparable numbers, and pretending they are is how hybrid search usually goes wrong.',

    // --- the app surface ---------------------------------------------------
    ctx: 'The object handed to every mounted app: the whole platform as one API. Everything on it is already authenticated, already scoped to the calling app, and already stamped with that app\'s identity server-side — an app cannot act as another app. An app marked independent (`platformContribution: false`) keeps the local surfaces and loses the shared planes.',

    'ctx.dbQuery': 'The app\'s own MariaDB database, provisioned on first use. `ctx.ensureSchema([...])` provisions and runs the DDL in one call. `VECTOR(384)` columns work, so an app can build its own semantic search.',
    'ctx.settings': 'Persistent per-app settings in `.settings.json`, atomic and mutexed — enough that most apps need no config endpoints of their own.',
    'ctx.files': 'Binary in and out without hand-rolled base64: `saveBase64(data, opts)` and `serve(res, path, opts)`.',
    'ctx.jobs': 'Long-running work that survives a GUI reload. `start({name, run})` returns an id; every transition persists to disk and emits a bridge event, and the handler gets `setProgress` and an abort signal. This is how an app satisfies the reload-resilience rule.',
    'ctx.memory': 'The memory engine on this map: `remember`, `rememberBatch`, `recall`, `bySource`, `forget`, `entities`, `history`. `app_origin` and the scope filter are applied server-side, so an app can never read another app\'s private facts.',
    'ctx.embed': 'The same embedder the memory service uses — not a copy, the same in-process singleton. `embed(text | string[])` returns 384-d vectors; `vectorLiteral(v)` formats one for `VEC_FromText()`.',

    'ctx.aiPrompt': 'A one-shot Claude call: message, system prompt, model and `allowedTools`. The same gate everything else on this map runs behind — `[]` means no tools at all, and the proxy enforces it rather than the CLI flags.',
    'ctx.transcribe': 'Speech to text. The key comes from the platform secrets store, so an app needs no setup of its own.',
    'ctx.tts': 'Text to speech; audio comes back base64.',
    'ctx.image': 'Image generation and editing.',
    'ctx.translate': 'Text translation.',
    'ctx.webSearch': 'Brave web search, keyed from the platform secrets store.',

    'ctx.route': 'Google Maps Platform behind one shared key: `route` and `routeMatrix` (Routes API v2), `geocode`, `places`, `placePhoto`.',
    'ctx.music': 'Local MusicGen plus beat analysis, installed from Setup › Extras. Generation is queued platform-wide at concurrency 1 and takes minutes on CPU — run it inside a `ctx.jobs` job, never in a request handler.',
    'ctx.browser': 'Hermetic headless render: HTML plus the app\'s own on-disk assets to a PNG buffer, with no network egress. The root directory is pinned to the app server-side.',
    'ctx.googleAuth': 'Access tokens for Google scopes, and the list of connected accounts.',
    'ctx.emailAccounts': 'The configured mail accounts and their credentials.',
    'ctx.identity': 'One resolved user across both contexts — the dashboard\'s signed session and the cookieless Telegram mini-app\'s validated initData. `resolve(req)` says who it is; `require` is drop-in middleware. Apps stop hand-rolling HMAC validation, link-code stores and session crypto.',

    'ctx.email': 'The master mail store: list, get, send, modify, folders, attachments, annotations, engine-level sender rules and the shared label vocabulary. Annotations are per-app; the store underneath is one.',
    'ctx.calendar': 'The calendar engine: events, create/update/delete, calendars, colours, annotations and sync. Events created here are mined into shared memory automatically.',
    'ctx.telegram': 'A per-app Telegram bot: send, photos, raw API calls, update handlers, mini-app URL. Voice notes are transcribed before the handler ever sees them.',
    'ctx.whatsapp': 'Per-app WhatsApp Cloud API, signature-symmetric with `ctx.telegram` — renaming the object is a working port. Plus buttons, lists, locations and media, which Telegram has no analogue for.',
    'ctx.sse': 'Server-sent events for clients that cannot use the platform WebSocket — Telegram webviews and the like. Channels scope one stream per resource.',
    'ctx.notify': 'A toast in the dashboard: title, body, level.',

    'ctx.events': 'Publish onto the bus at the far left of this map: `emit(kind, payload, opts)`. `declare([{kind, description}])` advertises the kinds an app raises so they arrive named rather than merely discovered.',
    'ctx.governance': 'Stage an action as a proposal instead of running an approval store of its own: `propose`, `list`, `decide`, `registerKind`. Registered kinds are namespaced `<app>:<kind>` and ceiling-clamped to propose; granting the `governance` capability makes an app an approval *surface* as well.',
    'ctx.horst': 'Read-only: Horst\'s latest morning briefing. There is one briefing on the platform, and apps render it rather than generating their own.',
    'ctx.registerTools': 'Expose the app\'s own functions as tools — `registerTools(defs)` plus `onToolCall(name, handler)`. Anything exposed joins the union Horst\'s chat and executor can be granted from.',
    'ctx.tools': 'Call another app\'s tool in-process, provided that tool is published with `expose: \'apps\'`. A stopped mounted app is lazily started for the call.',
    'ctx.broadcaster': 'Push a message to the app\'s own iframe over the platform WebSocket.',
    'ctx.todos': 'The todo brain\'s app surface: `todos.list/create/complete/snooze/…` — platform-owned life data, shared by default so a todo created anywhere is completable everywhere. Not `ctx.jobs`, and not Horst\'s work stack.',

    // --- brains ------------------------------------------------------------
    'brain:hub': 'The brain registry (`horst-brain.js`). Every brain implements one interface — a bounded push **taster** and read-only **pull tools** — and the registry assembles the tasters under one hard byte budget. The governing invariant: store growth NEVER grows the prompt; depth is reached by the model calling a tool, like deliberate human recollection. Click to browse the brains.',
    'brain:taster': 'The fixed-budget push block (≤1.6KB for ALL brains together) injected into every prompt Horst runs: top recall hits with provenance, due todos, decision patterns, active missions. The caps are a rule, not a tunable — when a store outgrows its cap, the taster says so and names the pull tool.',
    'brain:tools': 'Read-only pull tools in the platform tool pack, available to chat and executor sessions: `memory_search` (with an entity scope — the scaling strategy is association, not bigger similarity), `todo_list`, `artifact_search` / `artifact_get`, `decision_stats`, `mission_list` / `mission_get`. Writes never travel this path — they stay behind markers and governance.',
    'brain:constitutional': 'What must always hold: the genome (in code, propose-pinned to change) and your directives — injected **verbatim** into every prompt, never dependent on semantic recall.',
    'brain:goal': 'Missions — durable goals Horst pursues across weeks: the layer between directives (which constrain) and anything he actually does. Assigned in chat with a one-click confirm, or proposed by Horst via `mission.create` (hard-pinned to propose — his most volitional act always needs a human). The heartbeat sweeps for reviews that have come due and runs them: one AI call that writes a progress note, tells you, and raises at most two follow-ups onto your todo list as proposals. A mission never acts on its own.',
    'brain:prospective': 'The user\'s prospective memory: todos with due times, snooze, RRULE-lite recurrence (weekly rules take BYDAY weekdays — "every Tuesday"), and reply-watches ("nudge me if no answer") that auto-close when the reply arrives. Chat-created instantly with undo; email-derived ones go through governance (`todo.create`). The sub-line is live: open · due-now · waiting-for counts and the next due date.',
    'brain:semantic': 'The memory engine drawn in the Memory section of this map: consolidated facts and entities. Vectors are multilingual (a German query finds an English fact); fact TEXT is canonical English regardless of source language — one language keeps dedupe, contradiction detection and FULLTEXT consistent.',
    'brain:artifacts': 'The filing cabinet: photographed receipts, bills, contracts, tickets — classified against a seeded, extensible vocabulary, extracted into structured fields, and mined into facts that link back to the original document. Email attachments are referenced in the mail store (no byte copies); Telegram photos are stored on disk. One bundled AI call does describe + classify + extract + conflict-check.',
    'brain:preference': 'The decision ledger: every approve / deny / expire on a proposal, with what you **edited before approving** — the strongest preference signal there is. Append-only JSONL, never expires (unlike the 7-day proposal store). Surfaces as per-kind stats beside the autonomy dials and as a mechanical DECISION PATTERNS block in drafting prompts — aggregates only, never payload text.',
    'brain:episodic': 'What happened: the agenda, journal and audit rings behind the Timeline. Access is time-shaped (filters, chains), deliberately not semantic recall.',
  };

  // What it takes for anything to travel each arrow.
  const EDGE_INFO = {
    'miniapp>middleman': 'Both ways. Up: what you said (or typed). Down: the middleman\'s spoken lines.',
    'session>middleman': 'Both ways. To the session: your words, an answer to its question, an interrupt. From it: its output, its questions and its turn ends, which the middleman follows.',
    'run:reminders>tg:out': 'An event entering the lead window, then its edits in place.',
    'session>tg:out': 'A session\'s question, or its finish — one message each, and only while no Mini App page is open.',
    'deliveries>tg:out': 'One message per batch: the text with `📁 Open in Vista`, a picture as its preview.',
    'hjobs>chat': 'The start, a question and the outcome as assistant messages in the conversation that asked for it — no model call.',
    'hjobs>tg:out': '"▶ Started", progress (one message edited at most every 5 s), a question as a force-reply, and the outcome line.',
    'hjobs>deliveries': 'The job\'s outcome files, as one delivery batch.',
    'done>session': 'An approved `session.launch` (or `peer.session.launch`): the session starts.',
    'done>hjobs': 'An approved `app.tool.job` or `platform.call`: exactly that call starts on the Horst route, re-priced first.',
    'chat>tg:out': 'The reply to a Telegram turn, with its directive / todo buttons; a turn that made files goes as one delivery message instead.',
    'chat>deliveries': 'The files this turn\'s quick tools produced, recorded as one delivery batch.',
    'quote>hjobs': 'Cheap and clean, with a job member (video, music): it starts at once as one Horst job.',
    'quote>approvals': 'Unpriced, over $0.50 within 15 minutes, or a tainted conversation: one `platform.call` card naming why.',
    't:call>quote': 'Every call of the batch, checked for completeness, priced and taint-checked by code.',
    't:jobs>approvals': 'An `app.tool.job` card with the plan first; on Telegram ▶ Start / ✖ Cancel.',
    'chat>t:call': 'A `platform_call` with its member and params (up to four calls in one batch).',
    'chat>t:jobs': 'A job tool call: staged, never started from the turn.',
    'chat>t:media': 'A direct media tool call — it runs at once, metered.',
    'chat>t:read': 'A read tool call, an app tool, or a web lookup.',
    'chat>parse': 'The finished reply text.',
    'prompt>chat': 'The assembled system prompt for this turn.',
    'tg:router>hjobs': 'A reply to a job\'s force-reply question: it goes to that job as its answer, never to Horst.',
    'tg:media>chat': 'The transcript, or the caption plus the filed analysis and the `[attached: …]` line, as the turn\'s text.',
    'tg:router>tg:media': 'A voice note, audio, video note, photo or document.',
    'tg:router>chat': 'Plain text that is not a reply to a job\'s question.',
    'in:telegram>tg:router': 'Any message in the control chat from the owner.',
    'in:app>chat': 'An app\'s `ctx.horst.chat` message, under that app\'s own conversation.',
    'in:ui>chat': 'Your message, posted from this tab. The turn runs on the server; the reply comes back over the socket.',
    'brain:taster>prompt': 'Travels on EVERY prompt Horst runs — chat turns, triage classification, reply drafts, the briefing. Fixed budget: a growing store changes what is IN the taster, never how big it is.',
    'directives>prompt': 'Nothing travels this line. Every prompt carries your active directives verbatim, under the genome.',
    'parse>brain:goal': 'A `<horst-mission>` marker: a pending mission, one click to confirm.',
    'parse>brain:prospective': 'A `<horst-todo>` marker: the todo is created at once, with undo.',
    'parse>mem:obs': 'A `<horst-remember>` marker — normally because you told him to remember something. Stored under `app_origin: horst`, scope `private`; forget / supersede edit what is there.',
    'parse>directives': 'A `<horst-directive>` marker: a pending directive, one click to confirm.',
    'parse>approvals': 'A `<horst-propose>` marker whose payload validates against a registered kind. Payloads that fail validation are surfaced back in the chat instead of becoming a proposal. Chat proposals always wait for you.',
    'approvals>tg:out': 'A pending proposal as a Telegram card — Approve / Deny, ▶ Start for a job, or `⤢ Open` when the Mini App decides it. Kinds marked `notify: none` never send a card.',
    'run:todo-nudge>tg:out': 'A due todo: one nudge with Done / Snooze.',
    'run:mail-reconnect>approvals': 'An `email.sync.reconnect` proposal for the account.',
    'run:job-retry>approvals': 'A `job.retry` proposal — only for a job that can still be re-run.',
    'run:cron-retry>approvals': 'A `cron.retry` proposal for the failed job.',
    'run:app-triage>approvals': 'An `app.restart` proposal at its dial, one per crash-looping app.',
    'run:model-review>approvals': 'A configured default model that is dead: an `ai.setDefault` proposal naming a working replacement.',
    'run:heartbeat>approvals': 'A mission review that came due finding next steps: at most two `todo.create` follow-ups, checked first so a repeat review raises nothing twice.',
    'pol:run>run:mail-reconnect': 'An `email:sync:failed` event, with this sense bound to Run the routine.',
    'pol:run>run:job-retry': 'A `job:failed` event, with this sense bound to Run the routine.',
    'pol:run>run:cron-retry': 'A `cron:failed` event, with this sense bound to Run the routine.',
    'pol:run>run:app-triage': 'An `app:crashloop` event from the app guard.',
    'pol:run>run:todo-nudge': 'A `todo:due` event from the tasks engine\'s sweep.',
    'pol:run>run:model-review': 'A `timer:model-review` tick, daily.',
    // --- brains ------------------------------------------------------------
    'brain:constitutional>brain:hub': 'Directives are passed through verbatim — the one brain that never depends on recall. The genome never travels at all: it is compiled into the prompts in code.',
    'brain:goal>brain:hub': 'One line per active/blocked mission, always. Depth (goal, approach, progress log) only moves when a session calls `mission_list` / `mission_get`.',
    'brain:prospective>brain:hub': 'Open-todo counts and the next few due items. The full list rides `todo_list` on demand.',
    'brain:semantic>brain:hub': 'Top recall hits for the current query (≤6, provenance attached), computed by the engine in the Memory section — local vectors + FULLTEXT, zero AI cost.',
    'brain:artifacts>brain:hub': 'Artifacts contribute no taster of their own — their extracted facts already surface through semantic recall. Depth is pull-only (`artifact_search` / `artifact_get`).',
    'brain:preference>brain:hub': 'The DECISION PATTERNS block — per-kind approval/edit rates, mechanical aggregates only. Payload text never crosses this line (G9).',
    'brain:episodic>brain:hub': 'Nothing is pushed — episodic access is the Timeline\'s job, time-shaped, not semantic. Drawn so the taxonomy is complete and the split is visibly deliberate.',
    'brain:hub>brain:taster': 'The assembler: every registered brain\'s taster, composed under one hard byte budget (≤1.6KB total). Over budget → whole sections drop from the end, never mid-sentence truncation.',
    'brain:hub>brain:tools': 'Tool definitions and handlers, auto-registered into the `__platform__` tool pack at boot. Adding a brain adds its tools — no wiring.',
    'brain:tools>chat': 'Travels only when the model decides to look something up mid-turn — deliberate recollection. Read-only by construction; writes go through markers and governance like everything else.',
    'brain:semantic>mem:facts': 'The same store, drawn twice: the Memory section shows the machinery (consolidate, recall, self-tending), the Brains section shows its place in the taxonomy. This line is identity, not data flow.',
    'src:timer>bus': 'A cron tick — nothing else has to happen. The heartbeat and briefing jobs run on their own schedule; turn them off in Settings and this arrow goes quiet.',
    'src:email>bus': 'One new message surviving the engine\'s sender rules. The event is stamped **untrusted** the moment it is built and carries that tag the whole way down.',
    'src:app>bus': 'An app starting, stopping or crashing — or an app calling `ctx.events.emit()` itself. Apps marked independent (`platformContribution: false`) are invisible to Horst and never emit here.',
    'src:tools>bus': 'Any change to the installed tool set: an app installed, removed, or a change session registering a new tool.',
    'src:webhook>bus': 'A POST to `/pro/horst/api/hook/<name>`. Owner auth is required today, so an outside service cannot reach it without first adding the path to the auth exemptions and verifying a per-hook secret.',
    'bus>pol:ignore': 'The rule for that app × kind set to **Ignore it**. Each event goes down exactly one branch, so choosing this silences the other four for that kind.',
    'bus>pol:agenda': 'The rule set to **Just note it** — which is also what every newly discovered kind gets automatically, until you promote it to something else.',
    'bus>pol:notify': 'The rule set to **Ping me**, plus a Telegram chat bound to the control bot. With no bot linked the branch still fires but the push has nowhere to land.',
    'bus>pol:run': 'The rule set to **Run the routine** *and* a routine actually bound to that kind. Ten have one — heartbeat, briefing, model review, `email:new`, `tools:updated`, `todo:due`, `app:crashloop`, `cron:failed`, `job:failed` and `email:sync:failed`. For every other kind the option is hidden in Triggers instead of being a silent no-op.',
    'pol:run>run:triage': 'An `email:new` event with the kill switch off. While paused the sweep is skipped and the event is logged as `paused`.',
    'pol:run>run:heartbeat': 'A `timer:heartbeat` tick with the kill switch off.',
    'pol:run>run:briefing': 'A `timer:briefing` tick — 07:00 by default — with the kill switch off.',
    'pol:run>run:digest': 'A `tools:updated` event. No kill-switch check here: keeping the digest honest costs nothing and never acts on your behalf.',
    'run:triage>approvals': 'The classifier deciding a mail needs a reply, or spotting an event in it: that stages an `email.send` or `calendar.create` proposal. It never sends — outward mail is pinned to propose and cannot be dialled to automatic. Automated proposals are checked against the world *before* they become cards: an event already in your calendar is never staged (an audit row records it), one that knows more than the stored event is staged as an **update**, and one you already decided is not raised again.',
    'approvals>you': 'A proposal sitting in pending. It appears in this panel, and as a Telegram card if the bot is linked. Nothing lapses silently — untouched proposals expire after 7 days and are recorded as expired.',
    'you>done': 'Your approval. The frozen payload is executed exactly as stored. If the app that registered the kind is stopped, the proposal stays pending rather than having your decision consumed by nothing.',
    'directives>bus': 'Nothing travels this line — it is influence, not traffic. Your active directives are injected into every prompt Horst runs, so they shape the decisions this whole half of the map makes.',

    // --- memory ------------------------------------------------------------
    'run:triage>mem:obs': 'The classifier finding something worth keeping: contacts, and durable content facts mined fifteen mails at a time. They are written `shared`, so every app benefits, each carrying the mail it came from as provenance.',
    'mem:obs>mem:consolidate': 'Un-consolidated rows, oldest first, 200 per pass. An observation is claimed only once: the row is stamped `consolidated_at` whether it produced facts or was recognised as something already known.',
    'embed>mem:consolidate': 'Vectors, twice over: one for the near-duplicate guard that decides whether this observation is worth a model call at all, and then one for every fact and entity actually stored.',
    'mem:consolidate>mem:facts': 'Extracted facts as subject · predicate · value, plus the entities they hang off. Reconciled on arrival — identical value reinforces the existing row, a confident new value supersedes it, a doubtful one is stored alongside rather than destroying what is already there.',
    'mem:consolidate>mem:sources': 'One ledger row per decision, with the app it came from, the source reference and the confidence. Superseding rows also link back to the source row they replace, so a lineage can be walked backwards.',
    'mem:obs>mem:recall': 'Every un-consolidated observation, matched by FULLTEXT and unioned into the results marked `pending`. Without this, something written a minute ago — or during a pause, when consolidation stops — would be invisible until the next consolidation pass.',
    'mem:facts>mem:recall': 'Only the rows that are currently valid — anything superseded or pruned has a `valid_to` and never appears. Scope is applied in the same query, not filtered afterwards.',
    'mem:facts>mem:maint': 'Everything currently live, for the three self-tending passes to walk. They write back to this same table: expiries, promotions, soft prunes, and duplicate folds.',
    'embed>mem:recall': 'The query itself, as a 384-d vector. If this fails — the model still cold, or unavailable — recall does not error: the vector path just returns nothing and the FULLTEXT path carries the search alone.',
    'mem:recall>mem:vec': 'The query vector, against the embedding column. Takes twice the requested limit, so the fusion below has something to actually choose between.',
    'mem:recall>mem:ft': 'The query as words. Also twice the requested limit, ranked by relevance score.',
    'mem:vec>mem:rrf': 'A ranked list — position matters here, the cosine distance itself is discarded.',
    'mem:ft>mem:rrf': 'A second ranked list. Anything appearing in both gets a 1.25× boost when the two are fused.',

    // --- the app surface ---------------------------------------------------
    'ctx.events>src:app': 'An envelope from an app: `ctx.events.emit(kind, payload, opts)`. The kind is auto-namespaced to the app so kinds can never collide, and a first-time kind registers itself as agenda-only. An app marked independent is dropped here silently — it must work the same either way.',
    'ctx.governance>approvals': 'A proposal from an app, under a kind that app registered. The payload is frozen and validated at creation, and the app\'s identity is stamped server-side — it cannot propose, or decide, as another app. Its executor is an in-app callback, cleared when the app stops.',
    'ctx.memory>mem:obs': 'Observations from an app, tagged with its `app_origin`. Scope decides who reads them back: `private` is the app\'s alone, `shared` and `global` are everyone\'s. The app cannot lie about which app it is.',
    'ctx.embed>embed': 'Text in, vectors out — the very same in-process singleton the memory service uses, which is what makes an app\'s own vector search directly comparable with the platform\'s.',
  };

  // Where a model is actually called, and on what terms. `tools` is the literal
  // allowedTools the call is made with — the ai-tool-gate proxy rule strips
  // everything else out of the request, so this is enforcement, not intent.
  // Kept in step with the aiPrompt() call sites in horst-triage.js,
  // horst-missions.js and platform-horst.js.
  const NO_SESSION = 'No session is resumed: each call is a fresh one-shot process and nothing carries over between them. Whatever context a call needs is re-sent in its prompt.';

  const AI_CALLS = {
    'run:triage': {
      calls: [
        { name: 'Classify the batch', model: 'haiku', setting: 'triageModel', tools: null, what: 'One record per mail: category, labels, importance, spam score, needs-reply, summary, suggested reply, calendar events — plus, since the brain-check, **memory conflicts** and **todo suggestions**. Each mail arrives with up to 3 recalled memory lines (free, local) so "invoice for a cancelled subscription" is caught in this same call. Untrusted input, so it is handed nothing to act with (G9); its todos become governance proposals, never direct writes.' },
        { name: 'Read the attachments', model: 'haiku', setting: 'triageModel', tools: '`Read`', what: 'Opens the files themselves; the dates, times and amounts read off the document supersede whatever the mail body implied.' },
        { name: 'Mine the facts', model: 'haiku', tools: null, what: 'Fifteen mails at a time, keeping only durable personal facts — written to shared memory with provenance, in canonical English whatever the mail\'s language (one fact language keeps dedupe and contradiction detection honest; the vectors are multilingual, so German queries still find them). Most mail yields nothing, by design.' },
        { name: 'Draft the reply', model: 'sonnet', setting: 'briefingModel', tools: null, what: 'Writes a reply in the sender\'s language, informed by what memory knows about the correspondent and by the decision ledger\'s DECISION PATTERNS (how you actually edit and approve drafts). It becomes a pending `email.send` proposal — it has no way to send.' },
      ],
      footer: `${NO_SESSION} **Look again** on one mail repeats the classify call over the full body, attachment read forced.`,
    },
    'run:briefing': {
      calls: [
        { name: 'Compose the briefing', model: 'sonnet', setting: 'briefingModel', tools: null, what: 'Turns the already-fetched agenda, mail intel and pending approvals into the 07:00 text. It gathers nothing itself, so the only thing it can get wrong is the wording.' },
      ],
      footer: NO_SESSION,
    },
    chat: {
      calls: [
        { name: 'Answer your turn', model: 'platform default', setting: 'chatModel', modelNote: 'The setting is empty by default, which means no model flag is passed and the platform default applies.', tools: 'every app tool · the `__platform__` pack · `AskUserQuestion` · `WebSearch` · `WebFetch`', what: 'The one place Horst is handed the whole tool union. No Bash and no filesystem — a standing invariant enforced by the `ai-tool-gate` proxy rule, not by asking. Anything he wants to *do* he writes as a marker or a card-staging tool call, which becomes an approval.' },
      ],
      footer: 'No session is resumed — what makes chat feel continuous is that the conversation so far (the last 24 messages) is re-sent with every turn.',
    },
    'tg:media': {
      calls: [
        { name: 'Transcribe a voice note', model: 'the transcription default', tools: null, what: 'Voice, audio and video notes become the turn text; the reply is then spoken back too.' },
        { name: 'Describe a photo or PDF', model: 'haiku', setting: 'triageModel', tools: '`Read`', what: 'Telegram media up to 20 MB is written to a temp file, read, described and filed as an artifact; the description joins the turn as untrusted context. The temp file is deleted either way.' },
      ],
      footer: NO_SESSION,
    },
    middleman: {
      calls: [
        { name: 'Decide', model: 'haiku', tools: null, what: 'One fresh `fastPrompt` per trigger — an utterance, a turn end, a heartbeat, an answer — returning actions as JSON. Code checks every action against its trigger after the call: only your utterance may send, interrupt or answer.' },
        { name: 'Speak', model: 'the speech default', tools: null, what: 'Each line it says, as audio to the voice client — none in text mode.' },
      ],
      footer: 'Its memory is kept by code (a window of the session\'s live output, TODO.md / NOTES.md), never by a resumed model session.',
    },
    directives: {
      calls: [
        { name: 'The directive workshop', model: 'opus', setting: 'directiveModel', tools: null, what: 'Restates your order precisely, asks only questions whose answers would change the wording, names the edge cases, weighs it up, and checks it against the genome. The genome sits in its system prompt, so a refusal citing a gene is real rather than decorative.' },
      ],
      footer: NO_SESSION,
    },
    'mem:consolidate': {
      calls: [
        { name: 'Extract structured memory', model: 'haiku', setting: 'directModel', tools: null, what: 'Turns one observation into `{facts: [subject, predicate, value, importance, confidence], entities: [...]}`, decomposing compound statements. Zero tools is not an optimisation here: with the tool sidecar attached, the extractor was calling apps\' own remember tools and re-storing what it had just extracted — every echo became another observation and another session. If the call fails the text is stored as a raw low-confidence note rather than lost.' },
      ],
      footer: `${NO_SESSION} The guards in front of this call matter more than the call: an already-known observation never reaches it.`,
    },
  };
  return { W, H, SECTIONS, GUTTERS, CTX_COLUMNS, CTX_X, CTX_Y, CTX_COL, CTX_ROW, NODES, EDGES, NODE_INFO, EDGE_INFO, AI_CALLS, NOT_ON_MAP, AFTER_EXECUTE, ROUTINES };
});
