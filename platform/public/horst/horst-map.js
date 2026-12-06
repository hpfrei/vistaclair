// Horst system map — one live SVG of everything Horst is and does.
//
// Why this exists: Horst's parts were only visible as nine separate tabs of
// logs, so nobody could see that they form a single pipeline — or that half of
// it has never carried a single event. This draws the whole thing, animates it
// with real WebSocket traffic, and is honest about the cold paths.
//
// The graph is declared as data (NODES + EDGES) and rendered to SVG, so node
// counts, cold-path marking and drill-through targets all come from
// /pro/horst/api/map rather than being baked into markup.
//
// Node states:
//   cold   — never carried anything: dashed, dimmed, "never used" badge
//   idle   — has traffic, nothing happening right now
//   active — hit within the last couple of seconds: glow ring + pulse
//
// Hovering explains: NODE_INFO says what a box is, EDGE_INFO says what it takes
// for anything to travel an arrow, and AI_CALLS marks the boxes where a model
// is actually called (✦n beside the count) with its model, tool grant and
// session behaviour. Those three blocks are the only place the copy lives.
//
// The graph itself (boxes, edges, hover copy, coverage) is horst-map-data.js;
// the live player that plays the server's `horst:hop` signals in order is
// horst-map-play.js. The picture is a panorama in five sections, side by side:
//   pipeline  — the event lane (senses → bus → branches → routines) above the
//               chat lane (inputs → Telegram router → turn → markers / tools),
//               both ending at the approval plane
//   after     — what runs on after a yes: jobs, deliveries, agent sessions, the
//               voice middleman, the Mini App, and Telegram out
//   memory    — remember() → consolidate → facts, and recall's two search paths
//   ctx.*     — terminal boxes for everything an app can reach
//   brains    — the brain registry, its taster and pull tools
// It is far wider than any screen and scrolls rather than scaling down; ⌗ marks
// the one place text is tokenized, ⬡ the places a vector search happens.
(function () {
  'use strict';

  const { W, H, SECTIONS, CTX_COLUMNS, CTX_X, CTX_Y, CTX_COL, NODES, EDGES, NODE_INFO, EDGE_INFO, AI_CALLS } = window.HorstMapData;

  const KIND_KICKER = {
    source: 'A sense', router: 'The router', policy: 'A branch',
    routine: 'A built-in routine', deep: 'The thinking half',
    gate: 'The approval plane', owner: 'Your call', done: 'The outcome',
    law: 'Standing orders', input: 'An input', tool: 'A kind of tool',
    store: 'A table', engine: 'A moving part', search: 'A search path',
    api: 'The app surface', ctx: 'Exposed to apps',
  };

  const DRILL_HINT = {
    timeline: 'Click to open the Timeline, filtered to this',
    triggers: 'Click to set what happens to each kind of event',
    approvals: 'Click to open Approvals',
    chat: 'Click to open Chat',
    directives: 'Click to open Directives',
  };

  const byId = new Map(NODES.map((n) => [n.id, n]));
  const ROUTINE_NODE = new Map(NODES.filter((n) => n.routine).map((n) => [n.routine, n.id]));
  const EDGE_DIR = new Map();
  for (const e of EDGES) {
    EDGE_DIR.set(`${e.from}>${e.to}`, 'fwd');
    if (e.bidir) EDGE_DIR.set(`${e.to}>${e.from}`, 'rev');
  }
  const SVG_NS = 'http://www.w3.org/2000/svg';

  function el(name, attrs, parent) {
    const node = document.createElementNS(SVG_NS, name);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v != null) node.setAttribute(k, String(v));
    }
    if (parent) parent.appendChild(node);
    return node;
  }

  // Orthogonal-ish routing: leave right, enter left, with a soft S-curve. Keeps
  // the picture readable at every zoom without a layout library.
  function edgePath(a, b) {
    const x1 = a.x + a.w;
    const y1 = a.y + a.h / 2;
    const x2 = b.x;
    const y2 = b.y + b.h / 2;
    // Backwards or steeply-stacked edges (directives → bus, chat → approvals)
    // get a wider bow so they don't cut through the nodes between them.
    if (x2 < x1) {
      const dip = Math.max(a.y, b.y) + Math.max(a.h, b.h) + 46;
      return `M ${x1} ${y1} C ${x1 + 60} ${y1}, ${x2 - 60} ${dip}, ${x2 + b.w / 2} ${b.y + b.h}`;
    }
    const mid = x1 + (x2 - x1) / 2;
    return `M ${x1} ${y1} C ${mid} ${y1}, ${mid} ${y2}, ${x2} ${y2}`;
  }

  // Same-column edges: leave one face, enter the opposite one. Used where the
  // left-to-right router would swing a box-crossing bow instead.
  function vertPath(a, b) {
    const x1 = a.x + a.w / 2;
    const x2 = b.x + b.w / 2;
    const down = b.y > a.y;
    const y1 = down ? a.y + a.h : a.y;
    const y2 = down ? b.y : b.y + b.h;
    const mid = y1 + (y2 - y1) / 2;
    return `M ${x1} ${y1} C ${x1} ${mid}, ${x2} ${mid}, ${x2} ${y2}`;
  }

  // Long-haul routing: sidestep clear of the source (exitX), drop to a gutter
  // beneath the whole picture, run along it, rise next to the target (riseX),
  // then step in. Rounded corners so it reads as one line, not four segments.
  function gutterPath(a, b, g) {
    const R = 12;
    const gy = g.y;
    let d;
    let x1;
    if (g.exitX != null) {
      const from = g.exitX > a.x + a.w / 2 ? a.x + a.w : a.x;
      const cy = a.y + a.h / 2;
      x1 = g.exitX;
      const s = x1 > from ? 1 : -1;
      d = `M ${from} ${cy} L ${x1 - s * R} ${cy} Q ${x1} ${cy} ${x1} ${cy + R}`;
    } else {
      // dropX: where under the box the line leaves, when two lines leave one box
      x1 = g.dropX != null ? g.dropX : a.x + a.w / 2;
      d = `M ${x1} ${a.y + a.h}`;
    }
    const rx = g.riseX;
    const s1 = rx > x1 ? 1 : -1;
    d += ` L ${x1} ${gy - R} Q ${x1} ${gy} ${x1 + s1 * R} ${gy} L ${rx - s1 * R} ${gy} Q ${rx} ${gy} ${rx} ${gy - R}`;

    if (g.side === 'bottom') return `${d} L ${rx} ${b.y + b.h}`;
    const ex = g.side === 'right' ? b.x + b.w : b.x;
    const ey = b.y + b.h / 2 + (g.entryDy || 0);
    const s2 = ex > rx ? 1 : -1;
    return `${d} L ${rx} ${ey + R} Q ${rx} ${ey} ${rx + s2 * R} ${ey} L ${ex} ${ey}`;
  }

  // Behind: leave the left face, enter the right face of a box further left
  // (directives → bus, the parser → directives).
  function backPath(a, b) {
    const x1 = a.x;
    const y1 = a.y + a.h / 2;
    const x2 = b.x + b.w;
    const y2 = b.y + b.h / 2;
    const mid = x2 + (x1 - x2) / 2;
    return `M ${x1} ${y1} C ${mid} ${y1}, ${mid} ${y2}, ${x2} ${y2}`;
  }

  function pathFor(e, a, b) {
    if (e.gutter) return gutterPath(a, b, e.gutter);
    if (e.vert) return vertPath(a, b);
    if (e.back) return backPath(a, b);
    return edgePath(a, b);
  }

  function count(summary, node) {
    if (!summary) return null;
    if (node.id === 'chat') return summary.chat?.conversations ?? null;
    if (node.kind === 'source') return summary.sources?.[node.id.split(':')[1]] ?? 0;
    if (node.policy) return summary.policies?.[node.policy] ?? 0;
    if (node.routine) return summary.routines?.[node.routine] ?? 0;
    if (node.id === 'approvals') return summary.proposals?.pending ?? 0;
    if (node.id === 'done') return summary.proposals?.executed ?? 0;
    if (node.id === 'directives') return summary.directives?.active ?? 0;
    if (node.id === 'bus') return summary.window?.events ?? 0;
    const b = summary.brains || {};
    if (node.id === 'brain:semantic') return b.memory?.facts ?? null;
    if (node.id === 'brain:prospective') return b.todos?.open ?? null;
    if (node.id === 'brain:artifacts') return b.artifacts ?? null;
    if (node.id === 'brain:preference') return b.decisions ?? null;
    if (node.id === 'brain:goal') return b.missions ? (b.missions.active + b.missions.pending) : null;
    if (node.id === 'brain:constitutional') return summary.directives?.active ?? null;
    if (node.id === 'brain:episodic') return summary.window?.events ?? null;
    return null;
  }

  // Live sub-lines: nodes whose second line shows fresh numbers instead of a
  // static caption. Falls back to the declared sub while the store is dark.
  function liveSub(summary, node) {
    if (node.id !== 'brain:prospective') return null;
    const t = summary?.brains?.todos;
    if (!t) return null;
    const parts = [`${t.open || 0} open`, `${t.dueNow || 0} due`, `${t.waiting || 0} waiting`];
    if (t.nextDue) {
      const d = new Date(t.nextDue);
      if (!isNaN(d)) parts.push(`next ${d.toLocaleDateString([], { month: 'short', day: 'numeric' })}`);
    }
    return parts.join(' · ');
  }

  function isCold(summary, key) {
    if (!summary || !key) return false;
    return !!summary.cold?.[key];
  }

  // --- hover explainer -----------------------------------------------------

  function esc(s) {
    return String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  }

  // Inline markup for the copy above: `code` and **bold**. Escaping runs first,
  // so a literal `<horst-propose>` in the prose survives as text.
  function fmt(s) {
    return esc(s)
      .replace(/`([^`]+)`/g, '<code>$1</code>')
      .replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>')
      .replace(/\*([^*]+)\*/g, '<i>$1</i>');
  }

  // One block per model call: what it does, on which model, with which tools.
  function aiHtml(ai) {
    if (!ai) return '';
    const rows = ai.calls.map((c) => `<div class="hmap-ai-call">`
      + `<div class="hmap-ai-name">${esc(c.name)}</div>`
      + '<div class="hmap-ai-meta">'
      + `<span class="hmap-ai-chip model">${fmt(c.model)}</span>`
      + (c.setting ? `<span class="hmap-ai-chip set">${fmt(c.setting)}</span>` : '')
      + `<span class="hmap-ai-chip tools${c.tools ? '' : ' none'}">${c.tools ? fmt(c.tools) : 'no tools'}</span>`
      + '</div>'
      + (c.modelNote ? `<div class="hmap-ai-note">${fmt(c.modelNote)}</div>` : '')
      + `<div class="hmap-ai-what">${fmt(c.what)}</div>`
      + '</div>').join('');
    return `<div class="hmap-ai-block">`
      + `<div class="hmap-ai-head">✦ ${ai.calls.length} model call${ai.calls.length === 1 ? '' : 's'} here</div>`
      + rows
      + (ai.footer ? `<div class="hmap-ai-session">${fmt(ai.footer)}</div>` : '')
      + '</div>';
  }

  function tipHtml({ kicker, title, body, foot, cold, ai }) {
    return `<div class="hmap-tip-kicker">${esc(kicker)}</div>`
      + `<div class="hmap-tip-title">${esc(title)}</div>`
      + `<div class="hmap-tip-body">${fmt(body)}</div>`
      + (cold ? '<div class="hmap-tip-cold">Nothing has ever travelled this path.</div>' : '')
      + aiHtml(ai)
      + (foot ? `<div class="hmap-tip-foot">${esc(foot)}</div>` : '');
  }

  // A fixed-position panel parented to the host, so clearing the host on a view
  // change takes the tooltip (and its listeners) with it — no teardown call.
  function makeTip(host) {
    const tip = document.createElement('div');
    tip.className = 'hmap-tip';
    tip.setAttribute('role', 'tooltip');
    tip.hidden = true;
    host.appendChild(tip);

    let anchor = null;

    // Prefer down-right of the cursor; flip on whichever edge it would overrun.
    function place(x, y) {
      tip.style.left = '0px';
      tip.style.top = '0px';
      const r = tip.getBoundingClientRect();
      const pad = 10;
      let left = x + 18;
      let top = y + 18;
      if (left + r.width > window.innerWidth - pad) left = x - r.width - 18;
      if (top + r.height > window.innerHeight - pad) top = y - r.height - 18;
      tip.style.left = `${Math.max(pad, left)}px`;
      tip.style.top = `${Math.max(pad, top)}px`;
    }

    function show(target, spec, ev) {
      anchor = target;
      tip.innerHTML = tipHtml(spec);
      tip.hidden = false;
      if (ev && typeof ev.clientX === 'number' && ev.clientX) place(ev.clientX, ev.clientY);
      else {
        const r = target.getBoundingClientRect();
        place(r.left + r.width / 2, r.bottom - 8);
      }
    }

    function hide(target) {
      if (target && anchor !== target) return; // a newer anchor already took over
      anchor = null;
      tip.hidden = true;
    }

    // Keyboard focus gets the same explanation as the mouse.
    function bind(target, spec) {
      target.addEventListener('mouseenter', (ev) => show(target, spec, ev));
      target.addEventListener('mousemove', (ev) => { if (anchor === target) place(ev.clientX, ev.clientY); });
      target.addEventListener('mouseleave', () => hide(target));
      target.addEventListener('focus', () => show(target, spec));
      target.addEventListener('blur', () => hide(target));
    }

    return { bind, hide: () => hide() };
  }

  // --- render --------------------------------------------------------------

  function render(host, summary, opts) {
    const onDrill = (opts && opts.onDrill) || (() => {});
    host.innerHTML = '';

    // role=group, not img: the nodes inside are focusable buttons and the edges
    // carry their own labels — 'img' would make all of that presentational.
    // Explicit width/height (not 100%) is what makes the host scroll rather
    // than shrink the panorama to illegibility; zoom rewrites them.
    const svg = el('svg', {
      class: 'hmap', viewBox: `0 0 ${W} ${H}`, width: W, height: H,
      preserveAspectRatio: 'xMidYMid meet', role: 'group',
      'aria-label': 'Live map of Horst’s internals',
    }, host);

    const tip = makeTip(host);
    svg.addEventListener('mouseleave', () => tip.hide());
    // A fixed-position panel would otherwise hang in place while the map scrolls.
    host.closest('.map-wrap')?.addEventListener('scroll', () => tip.hide(), { passive: true });

    const defs = el('defs', {}, svg);
    const marker = el('marker', {
      id: 'hmap-arrow', viewBox: '0 0 8 8', refX: 7, refY: 4,
      markerWidth: 6, markerHeight: 6, orient: 'auto-start-reverse',
    }, defs);
    el('path', { d: 'M 0 0 L 8 4 L 0 8 z', class: 'hmap-arrowhead' }, marker);

    const gEdges = el('g', { class: 'hmap-edges' }, svg);
    const gFlow = el('g', { class: 'hmap-flow' }, svg);
    const gNodes = el('g', { class: 'hmap-nodes' }, svg);

    // band captions
    const bands = [
      { x: 70, label: 'SENSES' }, { x: 300, label: 'ROUTER' },
      { x: 540, label: 'WHAT HAPPENS' }, { x: 762, label: 'THE WORK' }, { x: 1100, label: 'YOU' },
      { x: 1320, label: 'AFTER A YES' },
      { x: 1880, label: 'MEMORY' }, { x: 2440, label: 'RECALL' },
      { x: CTX_X, label: 'WHAT YOUR APPS CAN CALL' }, { x: 4260, label: 'BRAINS' },
      // the second lane of the pipeline, under the event lane
      { x: 70, y: 432, label: 'CHAT — BYPASSES THE BUS' },
    ];
    for (const b of bands) el('text', { x: b.x, y: b.y || 36, class: 'hmap-band' }, svg).textContent = b.label;

    // A rail from the ctx hub down to each column, so the grid reads as one
    // surface fanning out rather than six unrelated panels.
    const ctxHub = byId.get('ctx');
    if (ctxHub) {
      const railY = CTX_Y - 32;
      const lastX = CTX_X + (CTX_COLUMNS.length - 1) * CTX_COL + 24;
      const drops = CTX_COLUMNS.map((_, ci) => `M ${CTX_X + ci * CTX_COL + 24} ${railY} L ${CTX_X + ci * CTX_COL + 24} ${railY + 12}`).join(' ');
      el('path', {
        class: 'hmap-rail',
        d: `M ${ctxHub.x + 24} ${ctxHub.y + ctxHub.h} L ${ctxHub.x + 24} ${railY} L ${lastX} ${railY} ${drops}`,
      }, gEdges);
    }

    // sub-captions over each ctx column
    CTX_COLUMNS.forEach((col, ci) => {
      el('text', { x: CTX_X + ci * CTX_COL, y: CTX_Y - 12, class: 'hmap-group' }, svg).textContent = col.label;
    });

    // edges first, so nodes sit on top
    const paths = new Map();
    for (const e of EDGES) {
      const a = byId.get(e.from);
      const b = byId.get(e.to);
      if (!a || !b) continue;
      const cold = isCold(summary, e.cold) || (e.policy && !(summary?.policies?.[e.policy]));
      const key = `${e.from}>${e.to}`;
      const id = `hmap-e-${e.from}-${e.to}`.replace(/[^\w-]/g, '_');
      const cls = ['hmap-edge'];
      if (cold) cls.push('cold');
      if (e.law) cls.push('law');
      if (e.trust === 'untrusted') cls.push('untrusted');
      if (e.dashedFlow) cls.push('bypass');
      if (e.reach) cls.push('reach');
      if (e.feed) cls.push('feed');
      if (e.bidir) cls.push('bidir');
      const d = pathFor(e, a, b);
      const p = el('path', {
        id, d, class: cls.join(' '),
        'marker-end': e.law ? null : 'url(#hmap-arrow)',
        'marker-start': e.bidir ? 'url(#hmap-arrow)' : null,
      }, gEdges);
      paths.set(key, p);

      // A 1.6px stroke is not a hover target. An invisible fat twin over the
      // same geometry takes the pointer and lights the real line up.
      const info = EDGE_INFO[key];
      if (info) {
        const hit = el('path', {
          d, class: 'hmap-edge-hit', role: 'img',
          'aria-label': `${a.label} to ${b.label}. ${info.replace(/[`*]/g, '')}`,
        }, gEdges);
        hit.addEventListener('mouseenter', () => p.classList.add('hover'));
        hit.addEventListener('mouseleave', () => p.classList.remove('hover'));
        tip.bind(hit, {
          kicker: e.law ? 'Influence, not traffic'
            : e.reach ? 'What an app sends over this'
              : e.feed ? 'What this feeds in'
                : 'What it takes to travel here',
          title: `${a.label} → ${b.label}`,
          body: info,
          cold: cold && !e.law && !e.reach,
        });
      }
    }

    // nodes
    for (const n of NODES) {
      const cold = isCold(summary, n.cold) || (n.policy && !(summary?.policies?.[n.policy]));
      const g = el('g', {
        class: `hmap-node k-${n.kind}${cold ? ' cold' : ''}${n.accent ? ' accent' : ''}`,
        'data-id': n.id, tabindex: n.drill ? 0 : null,
        role: n.drill ? 'button' : null,
      }, gNodes);

      el('rect', { x: n.x, y: n.y, width: n.w, height: n.h, rx: 11, class: 'hmap-box' }, g);
      el('rect', { x: n.x, y: n.y, width: n.w, height: n.h, rx: 11, class: 'hmap-glow' }, g);

      // Boxes too short for a second line (the ctx grid) put their sub inline
      // and right-aligned instead of stacking it below the label.
      const tight = n.h < 44;
      const cx = n.x + 13;
      const ty = n.y + (n.sub && !tight ? 22 : n.h / 2 + 4);
      if (n.icon) {
        el('text', { x: cx, y: ty, class: 'hmap-icon' }, g).textContent = n.icon;
      }
      el('text', { x: n.icon ? cx + 22 : cx, y: ty, class: 'hmap-label' }, g).textContent = n.label;
      if (n.sub && !tight) {
        el('text', { x: cx, y: n.y + 40, class: 'hmap-sub' }, g).textContent = liveSub(summary, n) || n.sub;
      }

      // One right-anchored run holds everything on the right of the box, so no
      // item has to be positioned against another's rendered width:
      //   ⌗ tokenizer · ⬡ vector search · ✦n model calls · then the live count
      //   (or, on a short box, the sub-label).
      const c = count(summary, n);
      const ai = AI_CALLS[n.id];
      const marks = n.marks || {};
      const trail = tight ? n.sub : (c != null ? String(c) : null);
      if (marks.tok || marks.vec || ai || trail) {
        const t = el('text', { x: n.x + n.w - 11, y: n.y + Math.min(22, n.h - 11), class: 'hmap-count' }, g);
        let gap = false;
        const add = (cls, text) => {
          el('tspan', { class: cls || null, dx: gap ? 5 : 0 }, t).textContent = text;
          gap = true;
        };
        if (marks.tok) add('hmap-mark-tok', '⌗');
        if (marks.vec) add('hmap-mark-vec', '⬡');
        if (ai) add('hmap-ai-mark', `✦${ai.calls.length}`);
        if (trail) add(tight ? 'hmap-sub-inline' : null, trail);
      }
      if (cold) {
        el('text', { x: n.x + n.w - 11, y: n.y + n.h - 9, class: 'hmap-never' }, g).textContent = 'never used';
      }

      // the timers node carries a live ECG that beats on every heartbeat
      if (n.id === 'src:timer') {
        el('path', {
          class: 'hmap-ecg',
          d: `M ${n.x + 8} ${n.y + n.h - 10} l 14 0 l 5 -9 l 6 17 l 6 -8 l 5 0`,
        }, g);
      }

      if (NODE_INFO[n.id]) {
        if (ai) g.classList.add('has-ai');
        tip.bind(g, {
          kicker: KIND_KICKER[n.kind] || 'On the map',
          title: n.label,
          body: NODE_INFO[n.id],
          cold,
          ai,
          foot: n.drill ? DRILL_HINT[n.drill.view] : null,
        });
      }

      if (n.drill) {
        g.classList.add('clickable');
        const go = () => onDrill(n.drill);
        g.addEventListener('click', go);
        g.addEventListener('keydown', (ev) => {
          if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); go(); }
        });
      }
    }

    const ctx = { svg, gFlow, paths, host, tip, zoom: 1 };
    setZoom(ctx, 1);
    return ctx;
  }

  // --- zoom & panning ------------------------------------------------------

  const ZOOM_MIN = 0.3;
  const ZOOM_MAX = 1.6;

  function setZoom(ctx, z) {
    const zoom = Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, z));
    ctx.zoom = zoom;
    ctx.svg.setAttribute('width', Math.round(W * zoom));
    ctx.svg.setAttribute('height', Math.round(H * zoom));
    ctx.tip?.hide();
    return zoom;
  }

  function wrapOf(ctx) {
    return ctx.host.closest('.map-wrap') || ctx.host.parentElement;
  }

  // "Fit" means fit the height — the whole vertical story on screen, scroll
  // sideways for the rest. Fitting the width would make 3540px unreadable.
  function fitZoom(ctx) {
    const wrap = wrapOf(ctx);
    if (!wrap) return 1;
    return setZoom(ctx, (wrap.clientHeight - 26) / H);
  }

  function scrollToSection(ctx, id) {
    const s = SECTIONS.find((x) => x.id === id);
    const wrap = wrapOf(ctx);
    if (!s || !wrap) return;
    wrap.scrollTo({ left: Math.max(0, s.x * ctx.zoom - 20), behavior: 'smooth' });
  }

  // --- animation -----------------------------------------------------------

  // Which policy branch an audit entry took. `policy` is the clean field; fall
  // back to parsing the outcome for entries dropped before routing.
  function branchFor(entry) {
    if (entry.policy) return entry.policy;
    if (/ignored/.test(entry.outcome || '')) return 'ignore';
    return null;
  }

  function routineFor(entry) {
    const m = /→ ran ([a-z-]+)/.exec(entry.outcome || '');
    return m ? m[1] : null;
  }

  function sourceNodeId(entry) {
    const s = entry.source;
    return byId.has(`src:${s}`) ? `src:${s}` : null;
  }

  function pulse(ctx, nodeId, ms) {
    const g = ctx.host.querySelector(`.hmap-node[data-id="${CSS.escape(nodeId)}"]`);
    if (!g) return;
    g.classList.remove('hit');
    // reflow so a repeat hit restarts the animation rather than being ignored
    void g.getBoundingClientRect();
    g.classList.add('hit');
    setTimeout(() => g.classList.remove('hit'), ms || 1400);
  }

  function beatEcg(ctx) {
    const p = ctx.host.querySelector('.hmap-ecg');
    if (!p) return;
    p.classList.remove('beat');
    void p.getBoundingClientRect();
    p.classList.add('beat');
    setTimeout(() => p.classList.remove('beat'), 900);
  }

  // Send one dot along an edge. Uses animateMotion + mpath so the browser walks
  // the real path geometry; the element removes itself when the motion ends.
  // `reverse` walks a two-way edge backwards; `count` > 1 rides along as ×n
  // (a folded burst, or a catch-up after the tab was away).
  function sendParticle(ctx, fromId, toId, { trust, dur = 900, delay = 0, reverse = false, count = 1 } = {}) {
    const p = ctx.paths.get(`${fromId}>${toId}`);
    if (!p) return;
    const g = el('g', { class: `hmap-dot-g${trust === 'untrusted' ? ' untrusted' : ''}` }, ctx.gFlow);
    el('circle', { r: count > 1 ? 6 : 4.5, class: `hmap-dot${trust === 'untrusted' ? ' untrusted' : ''}`, cx: 0, cy: 0 }, g);
    if (count > 1) el('text', { x: 8, y: -7, class: 'hmap-dot-count' }, g).textContent = `×${count}`;
    const motion = el('animateMotion', {
      dur: `${dur}ms`, begin: `${delay}ms`, fill: 'freeze',
      ...(reverse ? { keyPoints: '1;0', keyTimes: '0;1', calcMode: 'linear' } : {}),
    }, g);
    el('mpath', { href: `#${p.id}` }, motion);
    motion.addEventListener('endEvent', () => g.remove());
    // Safety net: endEvent is not fired by every engine in every state.
    setTimeout(() => g.remove(), delay + dur + 400);
  }

  // Animate one audit entry through the graph: source → bus → branch → routine.
  function flow(ctx, entry, speed = 1) {
    const src = sourceNodeId(entry);
    const branch = branchFor(entry);
    const routine = routineFor(entry);
    const trust = entry.trust;
    const step = 820 / speed;

    if (src) {
      pulse(ctx, src);
      if (entry.kind === 'timer:heartbeat') beatEcg(ctx);
      sendParticle(ctx, src, 'bus', { trust, dur: step });
    }
    const busDelay = src ? step : 0;
    setTimeout(() => pulse(ctx, 'bus'), busDelay);

    if (!branch) return;
    const polNode = { ignore: 'pol:ignore', agenda: 'pol:agenda', notify: 'pol:notify', 'run-action': 'pol:run' }[branch];
    if (!polNode) return;
    sendParticle(ctx, 'bus', polNode, { trust, dur: step, delay: busDelay });
    setTimeout(() => pulse(ctx, polNode), busDelay + step);

    if (branch === 'notify') setTimeout(() => pulse(ctx, 'tg:out'), busDelay + step * 1.5);
    if (routine) {
      const rNode = ROUTINE_NODE.get(routine);
      if (rNode) {
        sendParticle(ctx, polNode, rNode, { trust, dur: step * 0.7, delay: busDelay + step });
        setTimeout(() => pulse(ctx, rNode), busDelay + step * 1.7);
      }
    }
  }

  // Replay the audit ring so the map explains itself immediately. Horst fires
  // roughly one event every 15 minutes, so waiting for live traffic teaches
  // nothing on first open.
  function replay(ctx, entries, { speed = 20, onDone } = {}) {
    const rows = entries.slice(0, 200).slice().reverse();
    if (!rows.length) { onDone?.(); return () => {}; }
    let i = 0;
    let stopped = false;
    const gap = Math.max(90, 1400 / speed);
    const tick = () => {
      if (stopped) return;
      if (i >= rows.length) { onDone?.(); return; }
      flow(ctx, rows[i++], 2.2);
      setTimeout(tick, gap);
    };
    tick();
    return () => { stopped = true; };
  }

  // The live player on a rendered map: `horst:hop` signals in, particles and
  // pulses out (horst-map-play.js holds the ordering, folding and catch-up).
  function player(ctx, { onBacklog } = {}) {
    return window.HorstMapPlay.createPlayer({
      edgeOf: (from, to) => EDGE_DIR.get(`${from}>${to}`) || null,
      animate: ({ from, to, reverse, count, dur }) => {
        const trust = EDGES.find((e) => e.from === from && e.to === to)?.trust;
        sendParticle(ctx, from, to, { dur, reverse, count, trust });
      },
      pulse: (id) => pulse(ctx, id),
      onBacklog,
    });
  }

  window.HorstMap = {
    render, flow, replay, pulse, player,
    setZoom, fitZoom, scrollToSection,
    NODES, EDGES, SECTIONS, W, H, ZOOM_MIN, ZOOM_MAX,
  };
})();
