// The board view of a run of the session method "new" (docs/session-methods.md,
// docs/session-records.md): a bar above the composer that opens the board as a
// large modal of cards (the orchestrator's note, owner items and to-look-at list;
// one card per open row, decision and domain; the sessions), and the owner's
// edits there. public/sdk-panel.js calls window.methodViews[run.method]
// .render(run, panelEl) after every fetch of the run; this file registers the
// view for its method and the panel knows nothing else about it.
//
// Everything on the board is text written by sessions: it goes into the page
// with textContent only (no innerHTML, no markup, no inline style or handler).
// Every edit is one POST /api/orchestration/method-action (owner only: the
// dashboard's own cookie, credentials 'same-origin'); the view then fetches
// the run again and draws what the server holds. Nothing is kept in the browser
// but whether the modal is open.
(function () {
  'use strict';
  const views = (window.methodViews = window.methodViews || {});
  const states = new WeakMap();   // panel element -> its view state
  const ACTION_URL = '/api/orchestration/method-action';
  const RUN_URL = '/api/orchestration/run';

  // ---- pure helpers (also used by the test) ----------------------------------

  const clip = (s, n) => { s = String(s ?? ''); return s.length > n ? s.slice(0, n - 1) + '…' : s; };
  const fmtCost = (usd) => (typeof usd === 'number' && isFinite(usd) ? `$${usd < 0.1 ? usd.toFixed(3) : usd.toFixed(2)}` : '');
  const fmtTokens = (n) => (n >= 1e6 ? `${+(n / 1e6).toFixed(n % 1e6 ? 1 : 0)}M` : n >= 1000 ? `${Math.round(n / 1000)}k` : String(n));
  const costOf = (c) => (typeof c === 'number' ? c : c && typeof c === 'object' ? (c.usd ?? c.costUsd ?? c.totalUsd ?? c.total ?? null) : null);
  const arr = (v) => (Array.isArray(v) ? v : []);
  const csv = (s) => String(s ?? '').split(',').map((x) => x.trim()).filter(Boolean);

  // "142k (35%) · peak 180k"; '' with nothing known.
  function contextText(w) {
    const c = w && w.context;
    const peak = w && typeof w.contextPeak === 'number' && w.contextPeak > 0 ? w.contextPeak : 0;
    const parts = [];
    if (c && typeof c.tokens === 'number') parts.push(`${fmtTokens(c.tokens)}${typeof c.percent === 'number' ? ` (${c.percent}%)` : ''}`);
    if (peak && !(c && c.tokens >= peak)) parts.push(`peak ${fmtTokens(peak)}`);
    return parts.join(' · ');
  }

  // "status: summary" of a worker's last report; '' with none.
  function reportText(w) {
    const r = w && w.lastReport;
    if (!r) return '';
    return `${r.status || 'report'}${r.summary ? `: ${r.summary}` : ''}`;
  }

  // The one place a request body is built: the fields of each owner action as
  // POST /method-action takes them (src/method-new/view.js OWNER_ACTIONS).
  const bodies = {
    row: (runId, key, fields) => ({ runId, action: 'row', key, ...fields }),
    closeRow: (runId, key, look) => ({ runId, action: 'close_row', key, ...(look ? { look } : {}) }),
    decision: (runId, key, text) => ({ runId, action: 'decision', key, text }),
    removeDecision: (runId, key) => ({ runId, action: 'remove_decision', key }),
    removeEntry: (runId, domain, key) => ({ runId, action: 'remove_entry', domain, key }),
    removeDomainNote: (runId, domain, key) => ({ runId, action: 'remove_domain_note', domain, key }),
    removeTool: (runId, domain, key) => ({ runId, action: 'remove_tool', key, ...(domain ? { domain } : {}) }),
    looked: (runId, key) => ({ runId, action: 'looked', key }),
  };

  // The fields of a row edit that differ from the row (only those are sent: the
  // orchestrator's concurrent edit of another field is not overwritten).
  function rowChanges(row, v) {
    const out = {};
    for (const f of ['title', 'owner', 'check', 'state', 'task']) if (String(v[f] ?? '') !== String(row[f] ?? '')) out[f] = v[f];
    const touches = csv(v.touches);
    if (JSON.stringify(touches) !== JSON.stringify(arr(row.touches))) out.touches = touches;
    return out;
  }

  // ---- the request ------------------------------------------------------------

  // -> the answer, or { error } for a refusal, a non-200 answer or a network failure.
  async function post(body) {
    try {
      const res = await fetch(ACTION_URL, { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      const r = await res.json().catch(() => ({}));
      if (!res.ok) return { error: (r && r.error) || `The server answered ${res.status}` };
      return r && typeof r === 'object' ? r : { error: 'No answer from the server' };
    } catch (e) {
      return { error: `Could not reach the server: ${e.message}` };
    }
  }


  // The tone of a free-text row state: a badge colour, nothing more.
  function stateTone(text) {
    const t = String(text || '').toLowerCase();
    if (/block|stuck|fail|refus/.test(t)) return 'bad';
    if (/done|ready|review|verif|pass/.test(t)) return 'ok';
    if (/doing|work|progress|busy|running|build/.test(t)) return 'busy';
    return 'info';
  }

  // ---- drawing ----------------------------------------------------------------
  // The board opens as a modal over the dashboard (the bar above the composer is
  // its button). Inside: groups of cards. A card is built from sections; where
  // another feature adds a section to a card, it pushes a builder onto
  // SECTIONS.orchestrator or SECTIONS.domain (below): (ctx) => Element | null.

  const h = (tag, cls, text) => {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null && text !== '') e.textContent = String(text);
    return e;
  };
  const btn = (label, cls, onClick, title) => {
    const b = h('button', `mboard-btn ${cls || ''}`.trim(), label);
    b.type = 'button';
    if (title) b.title = title;
    b.addEventListener('click', onClick);
    return b;
  };
  const chip = (text, cls, title) => { const c = h('span', `mboard-chip ${cls || ''}`.trim(), text); if (title) c.title = title; return c; };
  const empty = (text) => h('div', 'mboard-empty', text);

  function group(title, count, hint) {
    const g = h('section', 'mboard-group');
    const head = h('div', 'mboard-group-head');
    head.append(h('span', 'mboard-group-title', title), h('span', 'mboard-group-count', count));
    if (hint) head.append(h('span', 'mboard-group-hint', hint));
    g.append(head);
    const cards = h('div', 'mboard-cards');
    g.append(cards);
    return { el: g, cards };
  }
  const card = (cls) => h('article', `mboard-card ${cls || ''}`.trim());
  // A labelled block of a card.
  function csec(label, cls) {
    const d = h('div', `mboard-csec ${cls || ''}`.trim());
    if (label) d.append(h('div', 'mboard-clbl', label));
    return d;
  }

  function field(label, input) {
    const l = h('label', 'mboard-field');
    l.append(h('span', 'mboard-field-lbl', label), input);
    return l;
  }
  function input(value, tag = 'input') {
    const i = h(tag, 'mboard-input');
    if (tag === 'input') i.type = 'text';
    i.value = value == null ? '' : String(value);
    return i;
  }

  const domainOf = (run, name) => (name ? arr(run && run.domains).find((d) => d.name === name) || null : null);
  // A tool's run line, as the stored tool has it: the whole line is the title of the shown one.
  const RUN_CLIP = 300;

  // The tools section of the orchestrator card (domainName null) and of a domain card:
  // one block per tool, with the owner's Remove.
  function toolsSec(s, run, tools, domainName) {
    const list = arr(tools);
    const k = csec(`Tools · ${list.length}`);
    if (!list.length) k.append(empty('No tools.'));
    for (const t of list) {
      const row = h('div', `mboard-tool${t.checkMe ? ' mboard-entry-check' : ''}`);
      const line = h('div', 'mboard-line');
      line.append(h('span', 'mboard-key', t.key), chip(t.kind === 'app' ? `app tool ${t.where || ''}`.trim() : t.kind, 'mboard-chip-plain'));
      if (t.checkMe) line.append(chip('check me', 'mboard-checkme'));
      if (t.at) line.append(chip(`written ${String(t.at).slice(0, 10)}`, 'mboard-chip-plain'));
      line.append(btn('Remove', 'mboard-danger mboard-small', () => {
        const from = domainName ? domainName : "the orchestrator's tools";
        if (typeof window.confirm === 'function' && !window.confirm(`Remove the tool "${clip(t.key, 60)}" from ${from}?`)) return;
        act(s, bodies.removeTool(run.runId, domainName, t.key));
      }));
      row.append(line);
      if (t.what) row.append(h('div', 'mboard-text', t.what));
      if (t.run) { const r = h('div', 'mboard-run', clip(t.run, RUN_CLIP)); r.title = String(t.run); row.append(r); }
      k.append(row);
    }
    return k;
  }

  // The session working on a row / in a domain: who, model, context, cost, last report.
  function sessionBlock(w, withPlace, run) {
    const b = h('div', 'mboard-sess');
    const top = h('div', 'mboard-line');
    top.append(h('span', 'mboard-key', w.id || w.name || w.worker || '—'));
    if (w.title && w.title !== w.id) top.append(h('span', 'mboard-sess-title', clip(w.title, 70)));
    if (w.state) top.append(chip(w.state, `mboard-tone-${w.state === 'busy' ? 'busy' : w.state === 'awaiting' ? 'bad' : 'info'}`));
    if (w.model) top.append(chip(w.model, 'mboard-chip-plain'));
    b.append(top);
    if (withPlace) {
      const pl = h('div', 'mboard-line');
      pl.append(chip(w.domain ? `domain ${w.domain}` : 'no domain', 'mboard-chip-plain'), chip(w.row ? `row ${w.row}` : 'no row', 'mboard-chip-plain'));
      const tl = arr(domainOf(run, w.domain) && domainOf(run, w.domain).tools);
      if (tl.length) pl.insertBefore(chip(`${tl.length} ${tl.length === 1 ? 'tool' : 'tools'}`, 'mboard-chip-plain', tl.map((t) => t.key).join(', ')), pl.children[1] || null);
      b.append(pl);
    }
    const stats = h('div', 'mboard-stats');
    const ctx = contextText(w);
    const cost = fmtCost(costOf(w.cost ?? w.costUsd));
    stats.append(h('span', '', `Context ${ctx || '—'}`), h('span', '', `Cost ${cost || '—'}`));
    b.append(stats);
    const rep = reportText(w);
    const r = h('div', 'mboard-report', rep ? clip(rep, 240) : 'No report yet.');
    if (rep) r.title = rep;
    b.append(r);
    return b;
  }

  const stopEditBar = (s, saveLabel, onSave, extra) => {
    const bar = h('div', 'mboard-bar');
    bar.append(btn(saveLabel, 'mboard-primary', onSave), btn('Cancel', '', () => stopEdit(s)));
    if (extra) bar.append(extra);
    return bar;
  };

  function rowCard(s, run, r) {
    const c = card('mboard-card-row');
    const top = h('div', 'mboard-chead');
    top.append(h('span', 'mboard-key', r.key));
    if (r.state) top.append(chip(clip(r.state, 60), `mboard-tone-${stateTone(r.state)}`, r.state));
    c.append(top);
    if (editing(s, 'row', r.key)) {
      const form = h('div', 'mboard-form');
      const ins = { title: input(r.title), owner: input(r.owner), touches: input(arr(r.touches).join(', ')), check: input(r.check), state: input(r.state), task: input(r.task, 'textarea') };
      form.append(field('Title', ins.title), field('Domain', ins.owner), field('Touches (comma separated)', ins.touches), field('Check', ins.check), field('State', ins.state), field('Task', ins.task));
      form.append(stopEditBar(s, 'Save', async () => {
        const v = Object.fromEntries(Object.entries(ins).map(([k, i]) => [k, i.value]));
        const fields = rowChanges(r, v);
        if (!Object.keys(fields).length) { stopEdit(s); return; }
        await act(s, bodies.row(run.runId, r.key, fields));
      }));
      c.append(form);
      return c;
    }
    c.append(h('h3', 'mboard-ctitle', r.title));
    if (r.owner || arr(r.touches).length) {
      const d = csec('Domains', 'mboard-chips');
      if (r.owner) d.append(chip(r.owner, 'mboard-chip-domain', 'owner domain'));
      for (const t of arr(r.touches)) d.append(chip(t, 'mboard-chip-plain', 'touched'));
      c.append(d);
    }
    const ot = arr(domainOf(run, r.owner) && domainOf(run, r.owner).tools);
    if (ot.length) {
      const k = csec(`Tools of ${r.owner} · ${ot.length}`, 'mboard-chips');
      for (const t of ot) k.append(chip(t.key, `mboard-chip-mono${t.checkMe ? ' mboard-checkme' : ''}`, `${t.what || ''}\n${t.run || ''}`));
      c.append(k);
    }
    if (r.check) { const k = csec('Check'); k.append(h('div', 'mboard-text', r.check)); c.append(k); }
    if (r.task) { const k = csec('Task'); k.append(h('div', 'mboard-text mboard-clamp', r.task)); c.append(k); }
    if (r.note) { const k = csec('Note'); k.append(h('div', 'mboard-text mboard-clamp mboard-dim', r.note)); c.append(k); }
    const ws = arr(run.workers).filter((w) => w.row === r.key);
    const sess = csec(ws.length === 1 ? 'Session' : 'Sessions', 'mboard-csec-sess');
    if (!ws.length) sess.append(empty('No session on this row.'));
    for (const w of ws) sess.append(sessionBlock(w, false, run));
    c.append(sess);
    if (editing(s, 'close', r.key)) {
      const form = h('div', 'mboard-form');
      const look = input('');
      form.append(field('Look at (optional: a note the owner reads later; nothing waits on it)', look));
      form.append(stopEditBar(s, 'Close row', () => act(s, bodies.closeRow(run.runId, r.key, look.value.trim()))));
      c.append(form);
    } else {
      const bar = h('div', 'mboard-bar mboard-cfoot');
      bar.append(btn('Edit', '', () => startEdit(s, 'row', r.key)), btn('Close', '', () => startEdit(s, 'close', r.key)));
      c.append(bar);
    }
    return c;
  }

  function decisionCard(s, run, d) {
    const c = card('mboard-card-decision');
    const top = h('div', 'mboard-chead');
    top.append(h('span', 'mboard-key', d.key));
    if (d.source) top.append(chip(`from ${d.source}`, 'mboard-chip-plain'));
    c.append(top);
    if (editing(s, 'decision', d.key)) {
      const form = h('div', 'mboard-form');
      const text = input(d.text, 'textarea');
      form.append(field('Decision', text));
      form.append(stopEditBar(s, 'Save', async () => {
        if (text.value === d.text) { stopEdit(s); return; }
        await act(s, bodies.decision(run.runId, d.key, text.value));
      }));
      c.append(form);
      return c;
    }
    c.append(h('div', 'mboard-text', d.text));
    const bar = h('div', 'mboard-bar mboard-cfoot');
    bar.append(btn('Edit', '', () => startEdit(s, 'decision', d.key)), btn('Remove', 'mboard-danger', () => {
      if (typeof window.confirm === 'function' && !window.confirm(`Remove the decision "${clip(d.key, 60)}"?`)) return;
      act(s, bodies.removeDecision(run.runId, d.key));
    }));
    c.append(bar);
    return c;
  }

  // Sections of the orchestrator card and of a domain card: (ctx) => Element | null,
  // ctx = { s, run, domain? }. Another feature adds its section by pushing a builder.
  const SECTIONS = {
    orchestrator: [
      ({ run }) => {
        const k = csec('Orchestrator note');
        const note = run.board && run.board.note;
        k.append(note ? h('div', 'mboard-text mboard-clamp', note) : empty('No note.'));
        return k;
      },
      ({ run }) => {
        const items = arr(run.board && run.board.items);
        const k = csec(`Owner items · ${items.length}`);
        if (!items.length) k.append(empty('No owner items.'));
        for (const i of items) {
          const li = h('div', 'mboard-item');
          const line = h('div', 'mboard-line');
          line.append(h('span', 'mboard-key', i.key));
          for (const b of arr(i.blocks)) line.append(chip(`blocks ${b}`, 'mboard-chip-plain'));
          li.append(line, h('div', 'mboard-text', i.question));
          k.append(li);
        }
        if (items.length) k.append(h('div', 'mboard-hint', 'Answered in "Your turn".'));
        return k;
      },
      ({ s, run }) => {
        const look = arr(run.board && run.board.look);
        const k = csec(`To look at · ${look.length}`);
        if (!look.length) k.append(empty('Nothing to look at.'));
        for (const l of look) {
          const li = h('div', 'mboard-item');
          const line = h('div', 'mboard-line');
          line.append(h('span', 'mboard-key', l.row));
          if (l.closedAt) line.append(chip(`closed ${l.closedAt}`, 'mboard-chip-plain'));
          line.append(btn('Seen', 'mboard-seen', () => act(s, bodies.looked(run.runId, l.row)), 'Take it off this list'));
          li.append(line, h('div', 'mboard-text', l.what));
          k.append(li);
        }
        k.append(h('div', 'mboard-hint', 'Information only: nothing waits on it.'));
        return k;
      },
      ({ s, run }) => toolsSec(s, run, run.board && run.board.tools, null),
    ],
    domain: [
      ({ s, run, domain: d }) => toolsSec(s, run, d.tools, d.name),
      // The notes other sessions left for this domain (an old run has none).
      ({ s, run, domain: d }) => {
        const list = arr(d.notes);
        const k = csec(`Notes · ${list.length}`);
        if (!list.length) { k.append(empty('No notes from other domains.')); return k; }
        for (const n of list) {
          const row = h('div', 'mboard-entry mboard-note');
          const line = h('div', 'mboard-line');
          line.append(h('span', 'mboard-key', n.key));
          if (n.from) line.append(chip(`from ${n.from}`, 'mboard-chip-plain'));
          if (n.at) line.append(chip(String(n.at).slice(0, 10), 'mboard-chip-plain'));
          line.append(btn('Remove', 'mboard-danger mboard-small', () => {
            if (typeof window.confirm === 'function' && !window.confirm(`Remove the note "${clip(n.key, 60)}" for ${clip(d.name, 60)}? Settle it first: an entry, a fix, or a row.`)) return;
            act(s, bodies.removeDomainNote(run.runId, d.name, n.key));
          }));
          row.append(line, h('div', 'mboard-text', n.text));
          k.append(row);
        }
        k.append(h('div', 'mboard-hint', "Left by other sessions; the domain's worker settles each before it closes its row."));
        return k;
      },
      ({ s, run, domain: d }) => {
        const k = csec(`Entries · ${arr(d.entries).length}`);
        if (!arr(d.entries).length) k.append(empty('No entries.'));
        for (const e of arr(d.entries)) {
          const row = h('div', `mboard-entry${e.checkMe ? ' mboard-entry-check' : ''}`);
          const line = h('div', 'mboard-line');
          line.append(h('span', 'mboard-key', e.key));
          if (e.checkMe) line.append(chip('check me', 'mboard-checkme'));
          if (e.source) line.append(chip(`from ${e.source}`, 'mboard-chip-plain'));
          line.append(btn('Remove', 'mboard-danger mboard-small', () => {
            if (typeof window.confirm === 'function' && !window.confirm(`Remove the entry "${clip(e.key, 60)}" from ${d.name}?`)) return;
            act(s, bodies.removeEntry(run.runId, d.name, e.key));
          }));
          row.append(line, h('div', 'mboard-text', e.text));
          k.append(row);
        }
        return k;
      },
      ({ run, domain: d }) => {
        const ws = arr(run.workers).filter((w) => w.domain === d.name);
        const k = csec('Working here');
        if (!ws.length) k.append(empty('No session in this domain.'));
        for (const w of ws) {
          const line = h('div', 'mboard-line');
          line.append(h('span', 'mboard-key', w.id || w.name || ''), chip(w.row ? `row ${w.row}` : 'no row', 'mboard-chip-plain'));
          if (w.state) line.append(chip(w.state, 'mboard-chip-plain'));
          k.append(line);
        }
        return k;
      },
    ],
  };

  function domainCard(s, run, d) {
    const c = card('mboard-card-domain');
    const top = h('div', 'mboard-chead');
    top.append(h('span', 'mboard-ctitle mboard-domain-name', d.name));
    if (arr(d.tools).length) top.append(chip(`${arr(d.tools).length} ${arr(d.tools).length === 1 ? 'tool' : 'tools'}`, 'mboard-chip-plain mboard-chip-tools'));
    if (arr(d.notes).length) top.append(chip(`${arr(d.notes).length} ${arr(d.notes).length === 1 ? 'note' : 'notes'}`, 'mboard-chip-plain mboard-chip-notes'));
    top.append(chip(`${arr(d.entries).length} ${arr(d.entries).length === 1 ? 'entry' : 'entries'}`, 'mboard-chip-plain'));
    c.append(top);
    if (d.area) c.append(h('div', 'mboard-text mboard-dim', d.area));
    if (arr(d.files).length) {
      const f = csec('Files', 'mboard-chips');
      for (const x of d.files) f.append(chip(x, 'mboard-chip-mono'));
      c.append(f);
    }
    for (const build of SECTIONS.domain) { const k = build({ s, run, domain: d }); if (k) c.append(k); }
    return c;
  }

  function orchestratorCard(s, run) {
    const c = card('mboard-card-orch');
    const grid = h('div', 'mboard-csecs');
    for (const build of SECTIONS.orchestrator) { const k = build({ s, run }); if (k) grid.append(k); }
    c.append(grid);
    return c;
  }

  const modalTitle = (run) => `Board · ${run.orchestrator || run.runId || ''}`;

  function summary(run) {
    const b = run.board;
    const rows = arr(b && b.rows), decisions = arr(b && b.decisions), look = arr(b && b.look), domains = arr(run.domains);
    const bits = [`${rows.length} open row${rows.length === 1 ? '' : 's'}`, `${decisions.length} decision${decisions.length === 1 ? '' : 's'}`];
    if (look.length) bits.push(`${look.length} to look at`);
    bits.push(`${domains.length} domain${domains.length === 1 ? '' : 's'}`);
    return `Board · ${bits.join(' · ')}`;
  }

  // The state of one panel: the bar above the composer, the modal when open.
  function stateOf(el) {
    let s = states.get(el);
    if (!s) {
      const root = h('div', 'mboard');
      const head = h('button', 'mboard-toggle');
      head.type = 'button';
      head.setAttribute('aria-expanded', 'false');
      head.setAttribute('aria-haspopup', 'dialog');
      root.append(head);
      s = { root, head, overlay: null, scroll: null, titleEl: null, msg: null, open: false, run: null, edit: null, stale: false, busy: false, onKey: null };
      head.addEventListener('click', () => openModal(s));
      states.set(el, s);
    }
    if (!s.root.parentNode) el.insertBefore(s.root, Array.from(el.children).find((c) => c.tagName === 'VC-COMPOSER') || null);
    return s;
  }

  function setMsg(s, text) {
    if (s.msg) { s.msg.textContent = text || ''; s.msg.classList.toggle('hidden', !text); }
    s.lastMsg = text || '';
  }

  function openModal(s) {
    if (s.open) return;
    s.open = true;
    s.head.setAttribute('aria-expanded', 'true');
    const overlay = h('div', 'mboard-overlay');
    const modal = h('div', 'mboard-modal');
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-modal', 'true');
    modal.setAttribute('tabindex', '-1');
    const bar = h('div', 'mboard-modal-head');
    s.titleEl = h('span', 'mboard-modal-title');
    s.subEl = h('span', 'mboard-modal-sub');
    const close = h('button', 'mboard-close', '×');
    close.type = 'button';
    close.title = 'Close (Esc)';
    close.setAttribute('aria-label', 'Close the board');
    close.addEventListener('click', () => closeModal(s));
    bar.append(s.titleEl, s.subEl, close);
    s.msg = h('div', 'mboard-msg hidden');
    s.msg.setAttribute('role', 'alert');
    s.scroll = h('div', 'mboard-scroll');
    modal.append(bar, s.msg, s.scroll);
    overlay.append(modal);
    // A click on the backdrop closes it, unless an editor is open (a stray click does not lose what is typed).
    overlay.addEventListener('mousedown', (e) => { if (e.target === overlay && !s.edit) closeModal(s); });
    // Esc: the open editor first, then the board. An input method's Esc is left alone.
    s.onKey = (e) => {
      if (e.key !== 'Escape' || e.isComposing) return;
      e.preventDefault?.();
      e.stopPropagation?.();
      if (s.edit) stopEdit(s); else closeModal(s);
    };
    document.addEventListener('keydown', s.onKey, true);
    s.overlay = overlay;
    document.body.appendChild(overlay);
    setMsg(s, s.lastMsg);
    draw(s, true);
    modal.focus?.();
  }

  function closeModal(s) {
    if (!s.open) return;
    s.open = false;
    s.edit = null;
    s.head.setAttribute('aria-expanded', 'false');
    if (s.onKey) document.removeEventListener('keydown', s.onKey, true);
    s.onKey = null;
    if (s.overlay) s.overlay.remove();
    s.overlay = s.scroll = s.titleEl = s.subEl = s.msg = null;
    s.head.focus?.();
  }

  // One owner action: POST, then show the server's state (a fetch of the run)
  // or the server's error text. -> true when the server accepted it.
  async function act(s, body) {
    if (s.busy) return false;
    s.busy = true;
    const r = await post(body);
    s.busy = false;
    if (r.error) {
      setMsg(s, r.error);
      await refetch(s);          // a stale row or entry: show what is there now (an open editor waits)
      return false;
    }
    setMsg(s, '');
    s.edit = null;
    await refetch(s);
    return true;
  }

  async function refetch(s) {
    const runId = s.run && s.run.runId;
    if (!runId) return;
    try {
      const res = await fetch(`${RUN_URL}?runId=${encodeURIComponent(runId)}`, { credentials: 'same-origin' });
      const run = await res.json();
      if (res.ok && run && !run.error) { s.run = run; draw(s); }
      else setMsg(s, (run && run.error) || `The server answered ${res.status}`);
    } catch (e) {
      setMsg(s, `Could not reach the server: ${e.message}`);
    }
  }

  const editing = (s, kind, key) => !!s.edit && s.edit.kind === kind && s.edit.key === key;
  function startEdit(s, kind, key) { s.edit = { kind, key }; setMsg(s, ''); draw(s, true); }
  function stopEdit(s) { s.edit = null; draw(s, true); }

  // Draws the run: the bar's summary always, the cards while the modal is open. While
  // an editor is open a newer run waits (typing is not wiped); `force` draws regardless.
  function draw(s, force) {
    const run = s.run || {};
    s.head.textContent = summary(run);
    if (!s.open || !s.scroll) return;
    if (s.edit && !force) { s.stale = true; return; }
    s.stale = false;
    const b = run.board;
    const rows = arr(b && b.rows), decisions = arr(b && b.decisions), domains = arr(run.domains), ws = arr(run.workers);
    s.titleEl.textContent = modalTitle(run);
    s.subEl.textContent = summary(run).replace(/^Board · /, '');
    const out = [];

    if (!b) {
      const g = group('Board', '');
      const c = card('mboard-card-wide');
      c.append(empty(run.todoText || 'There is no board for this run.'));
      g.cards.append(c);
      out.push(g.el);
    } else {
      const og = group('Orchestrator', '');
      og.cards.append(orchestratorCard(s, run));
      out.push(og.el);

      const rg = group('Open rows', rows.length);
      if (!rows.length) rg.cards.append(empty('No open rows.'));
      for (const r of rows) rg.cards.append(rowCard(s, run, r));
      out.push(rg.el);

      const dg = group('Decisions', decisions.length);
      dg.cards.classList.add('mboard-cards-compact');
      if (!decisions.length) dg.cards.append(empty('No decisions.'));
      for (const d of decisions) dg.cards.append(decisionCard(s, run, d));
      out.push(dg.el);
    }

    const mg = group('Domains', domains.length);
    mg.cards.classList.add('mboard-cards-masonry');
    if (!domains.length) mg.cards.append(empty('No domains.'));
    for (const d of domains) mg.cards.append(domainCard(s, run, d));
    out.push(mg.el);

    // Every session shows: on its row's card, and here those with no open row.
    const open = new Set(rows.map((r) => r.key));
    const loose = ws.filter((w) => !(w.row && open.has(w.row)));
    const sg = group(b ? 'Sessions without an open row' : 'Sessions', loose.length, `${ws.length} in all`);
    sg.cards.classList.add('mboard-cards-compact');
    if (!ws.length) sg.cards.append(empty('No sessions yet.'));
    else if (!loose.length) sg.cards.append(empty('Every session is on an open row.'));
    for (const w of loose) { const c = card('mboard-card-session'); c.append(sessionBlock(w, true, run)); sg.cards.append(c); }
    out.push(sg.el);

    const top = s.scroll.scrollTop;
    s.scroll.replaceChildren(...out);
    s.scroll.scrollTop = top;
  }

  function render(run, el) {
    if (!run || !el) return;
    const s = stateOf(el);
    s.run = run;
    // The panel went away with its modal open: the modal goes too.
    if (s.open && el.isConnected === false) { closeModal(s); }
    draw(s);
  }

  views.new = {
    render, sections: SECTIONS,
    _bodies: bodies, _rowChanges: rowChanges, _contextText: contextText, _reportText: reportText, _stateTone: stateTone, _post: post, _stateOf: (el) => states.get(el),
  };
})();
