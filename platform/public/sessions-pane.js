// Setup → Sessions: the session settings (`prefs:sessions:get` / `:set`,
// docs/session-limits.md). Per-method keys get one cell per method, the global
// keys one cell. `rowsOf` is pure (the test loads this file in vm); `render`
// draws the table with the Setup save feedback handed in by apps.js (`ctx`).
// Loaded on first use by apps.js (like vc-analytics.js), not a page script.
(function (root) {
  // Labels and hints are a convenience: a key without an entry shows its name.
  const LABELS = {
    workerRestartAt: ['Worker restart at', 'Context share (0 to under 1) at which a worker is restarted from its notes. 0 = never.'],
    doneNeedsVerified: ['Done needs verified', 'A worker report with status done is refused without a verified line.'],
    geminiWorkers: ['Gemini workers', 'An orchestrator may launch workers on Gemini (agy). Off: such a launch is refused until the owner switches it on for that session.'],
    secondStartAsk: ['Ask at a second start', 'Starting a session where one already runs in the same folder asks: open the running one or start separately.'],
    pruneImagesDays: ['Prune images after (days)', 'Session folders lose their images after this many days. 0 = off.'],
    pruneFolderDays: ['Delete folders after (days)', 'Session folders are deleted after this many days. 0 = off.'],
    agyWorkerContext: ['Agy worker context (tokens)', 'Context size an agy worker counts against.'],
    agyWorkerRestartTurns: ['Agy worker restart (turns)', 'An agy worker is restarted after this many turns.'],
  };

  const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);

  function typeOf(values) {
    for (const v of values) {
      if (typeof v === 'boolean') return 'boolean';
      if (typeof v === 'number') return 'number';
    }
    return 'text';
  }

  function labelOf(key) { return (LABELS[key] || [key])[0]; }
  function hintOf(key) { return (LABELS[key] || [])[1] || ''; }

  // The `prefs:sessions` answer → { methods, rows }. Rows: per-method keys first,
  // then global keys, each in the order the server sent them.
  //   row   = { key, label, hint, scope: 'method'|'global', type: 'boolean'|'number'|'text', cells }
  //   cells = [{ method, value }]  (method is null for a global key)
  function rowsOf(answer) {
    const a = isObj(answer) ? answer : {};
    const methods = Array.isArray(a.methods) ? a.methods.filter((m) => typeof m === 'string') : [];
    const rows = [];
    const per = isObj(a.perMethod) ? a.perMethod : {};
    for (const key of Object.keys(per)) {
      const byMethod = isObj(per[key]) ? per[key] : {};
      // methods the server named, then any extra method the key carries
      const ms = methods.concat(Object.keys(byMethod).filter((m) => !methods.includes(m)));
      const cells = ms.map((m) => ({ method: m, value: Object.prototype.hasOwnProperty.call(byMethod, m) ? byMethod[m] : null }));
      rows.push({ key, label: labelOf(key), hint: hintOf(key), scope: 'method', type: typeOf(cells.map((c) => c.value)), cells });
    }
    const glob = isObj(a.global) ? a.global : {};
    for (const key of Object.keys(glob)) {
      rows.push({ key, label: labelOf(key), hint: hintOf(key), scope: 'global', type: typeOf([glob[key]]), cells: [{ method: null, value: glob[key] }] });
    }
    return { methods, rows };
  }

  // What a control holds → the value to send; null when it cannot be one.
  function valueOf(type, el) {
    if (type === 'boolean') return !!el.checked;
    if (type === 'number') {
      const s = String(el.value).trim();
      const n = Number(s);
      return s === '' || !Number.isFinite(n) ? null : n;
    }
    return String(el.value);
  }

  function signature(model) {
    return JSON.stringify([model.methods, model.rows.map((r) => [r.key, r.scope, r.type, r.cells.map((c) => c.method)])]);
  }

  // Draw (or, when the keys are unchanged, just show the server's values in) the
  // table. ctx: { sendWs, escHtml, newReq, feedback, fbSpan, fbRestore, syncControl,
  // revertControl } — the apps.js Setup helpers.
  function render(rootEl, answer, ctx) {
    const model = rowsOf(answer);
    const sig = signature(model);
    if (rootEl.dataset.spSig === sig) {
      for (const el of rootEl.querySelectorAll('[data-sp-key]')) {
        const row = model.rows.find((r) => r.key === el.dataset.spKey);
        const cell = row && row.cells.find((c) => (c.method || '') === (el.dataset.spMethod || ''));
        if (cell && cell.value != null) ctx.syncControl(el, row.type === 'boolean' ? !!cell.value : cell.value);
      }
      return model;
    }
    rootEl.dataset.spSig = sig;
    const e = ctx.escHtml;
    const head = '<tr><th>Setting</th>' + model.methods.map((m) => `<th class="sp-method">${e(m)}</th>`).join('')
      + '<th class="sp-global">All methods</th></tr>';
    const cellHtml = (row, c) => {
      const fb = 'sessions:' + row.key + ':' + (c.method || 'global');
      if (c.value == null) return '<td class="sp-cell sp-none">&mdash;</td>';
      const id = 'spc-' + row.key + '-' + (c.method || 'global');
      const attrs = `id="${e(id)}" data-sp-key="${e(row.key)}" data-sp-method="${e(c.method || '')}" data-sp-type="${row.type}" data-fb="${e(fb)}"`;
      let ctl;
      if (row.type === 'boolean') ctl = `<input type="checkbox" ${attrs} ${c.value ? 'checked' : ''} aria-label="${e(row.label + (c.method ? ' ' + c.method : ''))}">`;
      else if (row.type === 'number') ctl = `<input type="number" step="any" min="0" ${attrs} value="${e(String(c.value))}" class="sp-num" aria-label="${e(row.label + (c.method ? ' ' + c.method : ''))}">`;
      else ctl = `<input type="text" ${attrs} value="${e(String(c.value))}" aria-label="${e(row.label)}">`;
      return `<td class="sp-cell">${ctl}${ctx.fbSpan(fb)}</td>`;
    };
    const body = model.rows.map((row) => {
      const span = row.scope === 'global' ? model.methods.length : 0;
      const cells = row.scope === 'global'
        ? `${span ? `<td class="sp-none" colspan="${span}"></td>` : ''}${cellHtml(row, row.cells[0])}`
        : row.cells.map((c) => cellHtml(row, c)).join('') + '<td class="sp-none"></td>';
      return `<tr><td class="sp-label" title="${e(row.hint)}">${e(row.label)}<div class="setup-hint">${e(row.hint)}</div></td>${cells}</tr>`;
    }).join('');
    rootEl.innerHTML = model.rows.length
      ? `<table class="sp-table"><thead>${head}</thead><tbody>${body}</tbody></table>`
      : '<div class="setup-hint">No session settings reported by the server.</div>';
    for (const el of rootEl.querySelectorAll('[data-sp-key]')) {
      const row = model.rows.find((r) => r.key === el.dataset.spKey);
      const cell = row.cells.find((c) => (c.method || '') === el.dataset.spMethod);
      ctx.syncControl(el, row.type === 'boolean' ? !!cell.value : cell.value);
      el.addEventListener('change', () => {
        const value = valueOf(row.type, el);
        if (value === null) { ctx.revertControl(el); ctx.feedback(el.dataset.fb, 'error', 'Enter a number'); return; }
        const reqId = ctx.newReq(el.dataset.fb, { el, revert: () => ctx.revertControl(el) });
        const msg = { type: 'prefs:sessions:set', key: row.key, value, reqId };
        if (row.scope === 'method') msg.method = el.dataset.spMethod;
        ctx.sendWs(msg);
      });
    }
    ctx.fbRestore(rootEl);
    return model;
  }

  const api = { rowsOf, labelOf, valueOf, render, LABELS };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.sessionsPane = api;
})(typeof window !== 'undefined' ? window : globalThis);
