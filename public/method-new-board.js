// The board view of a run of the session method "new" (docs/session-methods.md,
// docs/session-records.md): the open rows, the decisions, the owner items, the
// to-look-at list, the domains with their entries and a session table, and the
// owner's edits there. public/sdk-panel.js calls window.methodViews[run.method]
// .render(run, panelEl) after every fetch of the run; this file registers the
// view for its method and the panel knows nothing else about it.
//
// Everything on the board is text written by sessions: it goes into the page
// with textContent only (no innerHTML, no markup, no inline style or handler).
// Every edit is one POST /api/orchestration/method-action (owner only: the
// dashboard's own cookie, credentials 'same-origin'); the view then fetches
// the run again and draws what the server holds. Nothing is kept in the browser.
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

  // ---- drawing ----------------------------------------------------------------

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
  const meta = (text) => h('span', 'mboard-meta', text);

  function section(title, count, hint) {
    const s = h('section', 'mboard-sec');
    const head = h('div', 'mboard-sec-head');
    head.append(h('span', 'mboard-sec-title', title), h('span', 'mboard-sec-count', count));
    if (hint) head.append(h('span', 'mboard-sec-hint', hint));
    s.append(head);
    return s;
  }
  const empty = (text) => h('div', 'mboard-empty', text);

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

  function stateOf(el) {
    let s = states.get(el);
    if (!s) {
      const root = h('div', 'mboard');
      const head = h('button', 'mboard-toggle');
      head.type = 'button';
      head.setAttribute('aria-expanded', 'false');
      const body = h('div', 'mboard-body hidden');
      const msg = h('div', 'mboard-msg hidden');
      msg.setAttribute('role', 'alert');
      root.append(head, msg, body);
      s = { root, head, body, msg, run: null, open: false, edit: null, stale: false, busy: false };
      head.addEventListener('click', () => {
        s.open = !s.open;
        head.setAttribute('aria-expanded', String(s.open));
        body.classList.toggle('hidden', !s.open);
      });
      states.set(el, s);
    }
    if (!s.root.parentNode) el.insertBefore(s.root, Array.from(el.children).find((c) => c.tagName === 'VC-COMPOSER') || null);
    return s;
  }

  function setMsg(s, text) {
    s.msg.textContent = text || '';
    s.msg.classList.toggle('hidden', !text);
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

  function rowEl(s, run, r) {
    const li = h('div', 'mboard-row');
    const top = h('div', 'mboard-line');
    top.append(h('span', 'mboard-key', r.key), h('span', 'mboard-title', r.title));
    if (r.state) top.append(h('span', 'mboard-chip', clip(r.state, 60)));
    li.append(top);
    const sub = h('div', 'mboard-sub');
    if (r.owner) sub.append(meta(`domain ${r.owner}`));
    if (arr(r.touches).length) sub.append(meta(`touches ${r.touches.join(', ')}`));
    if (r.check) sub.append(meta(`check: ${r.check}`));
    if (sub.children.length) li.append(sub);
    if (r.task) li.append(h('div', 'mboard-text', r.task));
    if (r.note) li.append(h('div', 'mboard-text mboard-note', r.note));
    if (editing(s, 'row', r.key)) {
      const form = h('div', 'mboard-form');
      const ins = { title: input(r.title), owner: input(r.owner), touches: input(arr(r.touches).join(', ')), check: input(r.check), state: input(r.state), task: input(r.task, 'textarea') };
      form.append(field('Title', ins.title), field('Domain', ins.owner), field('Touches (comma separated)', ins.touches), field('Check', ins.check), field('State', ins.state), field('Task', ins.task));
      const bar = h('div', 'mboard-bar');
      bar.append(btn('Save', 'mboard-primary', async () => {
        const v = Object.fromEntries(Object.entries(ins).map(([k, i]) => [k, i.value]));
        const fields = rowChanges(r, v);
        if (!Object.keys(fields).length) { stopEdit(s); return; }
        await act(s, bodies.row(run.runId, r.key, fields));
      }), btn('Cancel', '', () => stopEdit(s)));
      form.append(bar);
      li.append(form);
    } else if (editing(s, 'close', r.key)) {
      const form = h('div', 'mboard-form');
      const look = input('');
      form.append(field('Look at (optional: a note the owner reads later; nothing waits on it)', look));
      const bar = h('div', 'mboard-bar');
      bar.append(btn('Close row', 'mboard-primary', () => act(s, bodies.closeRow(run.runId, r.key, look.value.trim()))), btn('Cancel', '', () => stopEdit(s)));
      form.append(bar);
      li.append(form);
    } else {
      const bar = h('div', 'mboard-bar');
      bar.append(btn('Edit', '', () => startEdit(s, 'row', r.key)), btn('Close', '', () => startEdit(s, 'close', r.key)));
      li.append(bar);
    }
    return li;
  }

  function decisionEl(s, run, d) {
    const li = h('div', 'mboard-row');
    const top = h('div', 'mboard-line');
    top.append(h('span', 'mboard-key', d.key));
    if (d.source) top.append(meta(`from ${d.source}`));
    li.append(top);
    if (editing(s, 'decision', d.key)) {
      const form = h('div', 'mboard-form');
      const text = input(d.text, 'textarea');
      form.append(field('Decision', text));
      const bar = h('div', 'mboard-bar');
      bar.append(btn('Save', 'mboard-primary', async () => {
        if (text.value === d.text) { stopEdit(s); return; }
        await act(s, bodies.decision(run.runId, d.key, text.value));
      }), btn('Cancel', '', () => stopEdit(s)));
      form.append(bar);
      li.append(form);
    } else {
      li.append(h('div', 'mboard-text', d.text));
      const bar = h('div', 'mboard-bar');
      bar.append(btn('Edit', '', () => startEdit(s, 'decision', d.key)), btn('Remove', 'mboard-danger', () => {
        if (typeof window.confirm === 'function' && !window.confirm(`Remove the decision "${clip(d.key, 60)}"?`)) return;
        act(s, bodies.removeDecision(run.runId, d.key));
      }));
      li.append(bar);
    }
    return li;
  }

  function domainEl(s, run, d) {
    const box = h('div', 'mboard-domain');
    const top = h('div', 'mboard-line');
    top.append(h('span', 'mboard-key', d.name));
    if (d.area) top.append(h('span', 'mboard-title', d.area));
    box.append(top);
    if (arr(d.files).length) box.append(h('div', 'mboard-sub', `files: ${d.files.join(', ')}`));
    if (!arr(d.entries).length) box.append(empty('No entries.'));
    for (const e of arr(d.entries)) {
      const row = h('div', 'mboard-entry');
      const line = h('div', 'mboard-line');
      line.append(h('span', 'mboard-key', e.key));
      if (e.checkMe) line.append(h('span', 'mboard-chip mboard-checkme', 'check me'));
      if (e.source) line.append(meta(`from ${e.source}`));
      row.append(line, h('div', 'mboard-text', e.text));
      const bar = h('div', 'mboard-bar');
      bar.append(btn('Remove', 'mboard-danger', () => {
        if (typeof window.confirm === 'function' && !window.confirm(`Remove the entry "${clip(e.key, 60)}" from ${d.name}?`)) return;
        act(s, bodies.removeEntry(run.runId, d.name, e.key));
      }));
      row.append(bar);
      box.append(row);
    }
    return box;
  }

  function sessionsEl(run) {
    const ws = arr(run.workers);
    const sec = section('Sessions', ws.length);
    if (!ws.length) { sec.append(empty('No sessions yet.')); return sec; }
    const t = h('table', 'mboard-table');
    const hr = h('tr');
    for (const c of ['Session', 'Domain', 'Row', 'Context', 'Cost', 'Last report']) hr.append(h('th', '', c));
    t.append(hr);
    for (const w of ws) {
      const tr = h('tr');
      const rep = reportText(w);
      const cost = fmtCost(costOf(w.cost ?? w.costUsd));
      const cells = [w.id || w.name || w.worker || '', w.domain || '', w.row || '', contextText(w), cost, rep ? clip(rep, 200) : ''];
      cells.forEach((c, i) => {
        const td = h('td', i === 5 ? 'mboard-rep' : '', c || '—');
        if (i === 5 && rep) td.title = rep;
        tr.append(td);
      });
      t.append(tr);
    }
    sec.append(t);
    return sec;
  }

  // Draws the run into the state's body. While an editor is open a new run waits
  // (typing is not wiped by a report coming in); `force` draws regardless.
  function draw(s, force) {
    if (s.edit && !force) { s.stale = true; return; }
    s.stale = false;
    const run = s.run || {};
    const b = run.board;
    const rows = arr(b && b.rows), decisions = arr(b && b.decisions), items = arr(b && b.items), look = arr(b && b.look);
    const domains = arr(run.domains);
    const bits = [`${rows.length} open row${rows.length === 1 ? '' : 's'}`, `${decisions.length} decision${decisions.length === 1 ? '' : 's'}`];
    if (look.length) bits.push(`${look.length} to look at`);
    bits.push(`${domains.length} domain${domains.length === 1 ? '' : 's'}`);
    s.head.textContent = `Board · ${bits.join(' · ')}`;
    const out = [];
    if (!b) {
      out.push(empty(run.todoText || 'There is no board for this run.'));
    } else {
      if (b.note) { const n = section('Orchestrator note', ''); n.append(h('div', 'mboard-text', b.note)); out.push(n); }
      const rs = section('Open rows', rows.length);
      if (!rows.length) rs.append(empty('No open rows.'));
      for (const r of rows) rs.append(rowEl(s, run, r));
      out.push(rs);

      const ds = section('Decisions', decisions.length);
      if (!decisions.length) ds.append(empty('No decisions.'));
      for (const d of decisions) ds.append(decisionEl(s, run, d));
      out.push(ds);

      const os = section('Owner items', items.length, 'answered in "Your turn"');
      if (!items.length) os.append(empty('No owner items.'));
      for (const i of items) {
        const li = h('div', 'mboard-row');
        li.append(h('div', 'mboard-line', i.key), h('div', 'mboard-text', i.question));
        if (arr(i.blocks).length) li.append(h('div', 'mboard-sub', `blocks ${i.blocks.join(', ')}`));
        os.append(li);
      }
      out.push(os);

      const ls = section('To look at', look.length, 'information only: nothing waits on it');
      if (!look.length) ls.append(empty('Nothing to look at.'));
      for (const l of look) {
        const li = h('div', 'mboard-row');
        const top = h('div', 'mboard-line');
        top.append(h('span', 'mboard-key', l.row));
        if (l.closedAt) top.append(meta(`closed ${l.closedAt}`));
        li.append(top, h('div', 'mboard-text', l.what));
        const bar = h('div', 'mboard-bar');
        bar.append(btn('Seen', '', () => act(s, bodies.looked(run.runId, l.row)), 'Take it off this list'));
        li.append(bar);
        ls.append(li);
      }
      out.push(ls);
    }

    const dm = section('Domains', domains.length);
    if (!domains.length) dm.append(empty('No domains.'));
    for (const d of domains) dm.append(domainEl(s, run, d));
    out.push(dm, sessionsEl(run));
    s.body.replaceChildren(...out);
  }

  function render(run, el) {
    if (!run || !el) return;
    const s = stateOf(el);
    s.run = run;
    draw(s);
  }

  views.new = { render, _bodies: bodies, _rowChanges: rowChanges, _contextText: contextText, _reportText: reportText, _post: post, _stateOf: (el) => states.get(el) };
})();
