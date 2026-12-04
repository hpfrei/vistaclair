// Setup → Sessions: the session settings (`prefs:sessions:get` / `:set`,
// docs/session-limits.md): one row per setting, one value column. `rowsOf` is pure (the test loads this file in vm); `render`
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
    orchRefreshAt: ['Orchestrator refresh at (%)', 'An orchestrator is refreshed (a fresh one takes over from its notes) when its context reaches this share of its compaction point: 50 to 90. During a long turn the level is 10 points higher, at most 95. It is always below auto-compaction, so an orchestrator refreshes instead of compacting. Applies to running orchestrators at their next check.'],
    contextWindowCap: ['Context cap (tokens)', 'Agent SDK sessions auto-compact at this many tokens (100000 to 1000000), whatever the model\'s window. 0 = no cap: the model\'s full window. Applies to sessions started or resumed afterwards.'],
    depthGuard: ['Spawn-depth guard', 'A subagent may not start further subagents (Agent, Task, Workflow); the main session delegates freely. Agent SDK sessions and app AI calls started afterwards.'],
    voiceHeartbeatSec: ['Voice heartbeat (s)', 'Seconds without feedback before the voice middleman reports progress. 0 = off, otherwise 15 to 3600.'],
    voiceQuestionGapMin: ['Voice question gap (min)', 'Minimum minutes between questions the voice middleman asks a session on its own: 1 to 120.'],
    inspectorTtsKeepHours: ['Speech log keep (hours)', 'The Inspector keeps the speech (TTS) calls and their audio this many hours: 0 = log nothing and delete what exists, otherwise 1 to 720.'],
    apiTimeoutMs: ['API timeout (ms)', 'How long an Agent SDK session or app AI call waits for the API (API_TIMEOUT_MS). 0 = the Claude CLI\'s own timeout. Applies to sessions started afterwards.'],
    sessionEffort: ['Effort', 'Reasoning effort of Agent SDK sessions that name none of their own: low, medium, high, xhigh or max. Empty = the model\'s own default.'],
    agyWorkerRestartTurns: ['Agy worker restart (turns)', 'An agy worker is restarted after this many turns.'],
  };

  const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);

  function typeOf(v) {
    if (typeof v === 'boolean') return 'boolean';
    if (typeof v === 'number') return 'number';
    return 'text';
  }

  function labelOf(key) { return (LABELS[key] || [key])[0]; }
  function hintOf(key) { return (LABELS[key] || [])[1] || ''; }

  // The `prefs:sessions` answer ({ settings: { key: value } }) → { rows }, in the order the server sent them.
  //   row = { key, label, hint, type: 'boolean'|'number'|'text', value }
  function rowsOf(answer) {
    const a = isObj(answer) ? answer : {};
    const settings = isObj(a.settings) ? a.settings : {};
    const rows = Object.keys(settings).map((key) => ({ key, label: labelOf(key), hint: hintOf(key), type: typeOf(settings[key]), value: settings[key] }));
    return { rows };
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
    return JSON.stringify(model.rows.map((r) => [r.key, r.type]));
  }

  // The reqId of a typed value's save names its setting, so apps.js can settle
  // the row's form group from the server's ack / error: `sp:<key>:<n>`.
  const REQ_RE = /^sp:([^:]+):/;
  function groupOfReq(reqId) { const m = REQ_RE.exec(String(reqId || '')); return m ? 'sessions:' + m[1] : null; }

  // Draw (or, when the keys are unchanged, just show the server's values in) the
  // table. A switch applies at once (Setup kind 1: Saving…, ✓ Saved on the ack); a
  // typed value is a one-field form group per row (kind 2): "Unsaved changes" from
  // the first keystroke, a Save button, Enter saves, ✓ Saved after the ack, the
  // server's rule text at the field when it refuses. A re-render keeps an edit.
  // ctx: { sendWs, escHtml, newReq, feedback, fbSpan, fbRestore, syncControl,
  // revertControl, formGroup, fbSlot, saveRow } — the apps.js Setup helpers.
  let seq = 0;
  function render(rootEl, answer, ctx) {
    const model = rowsOf(answer);
    const sig = signature(model);
    const groups = rootEl._spGroups || (rootEl._spGroups = {});
    if (rootEl.dataset.spSig === sig) {
      for (const el of rootEl.querySelectorAll('[data-sp-key]')) {
        const row = model.rows.find((r) => r.key === el.dataset.spKey);
        if (!row || row.value == null) continue;
        const v = row.type === 'boolean' ? !!row.value : row.value;
        const g = groups[row.key];
        if (g) g.sync(() => ctx.syncControl(el, v)); // an unsaved edit is left alone
        else ctx.syncControl(el, v);
      }
      return model;
    }
    // The table is rebuilt: carry the typed-but-unsaved values over.
    const edits = {};
    for (const [key, g] of Object.entries(groups)) {
      const old = rootEl.querySelector('#spc-' + key);
      if (g.dirty && old) edits[key] = old.value;
    }
    for (const k of Object.keys(groups)) delete groups[k];
    rootEl.dataset.spSig = sig;
    const e = ctx.escHtml;
    const head = '<tr><th>Setting</th><th class="sp-value">Value</th></tr>';
    const cellHtml = (row) => {
      const fb = 'sessions:' + row.key;
      if (row.value == null) return '<td class="sp-cell sp-none">&mdash;</td>';
      const attrs = `id="${e('spc-' + row.key)}" data-sp-key="${e(row.key)}" data-sp-type="${row.type}" data-fb="${e(fb)}"`;
      let ctl;
      let save = '';
      if (row.type === 'boolean') ctl = `<input type="checkbox" ${attrs} ${row.value ? 'checked' : ''} aria-label="${e(row.label)}">`;
      else {
        if (row.type === 'number') ctl = `<input type="number" step="any" min="0" ${attrs} value="${e(String(row.value))}" class="sp-num" aria-label="${e(row.label)}">`;
        else ctl = `<input type="text" ${attrs} value="${e(String(row.value))}" aria-label="${e(row.label)}">`;
        save = ctx.fbSlot(fb) + ctx.saveRow(`<button type="button" class="setup-btn setup-btn-primary sp-save" id="${e('sps-' + row.key)}" data-sp-save="${e(row.key)}" disabled>Save</button>`);
      }
      return `<td class="sp-cell">${ctl}${save || ctx.fbSpan(fb)}</td>`;
    };
    const body = model.rows.map((row) => `<tr><td class="sp-label" title="${e(row.hint)}">${e(row.label)}<div class="setup-hint">${e(row.hint)}</div></td>${cellHtml(row)}</tr>`).join('');
    rootEl.innerHTML = model.rows.length
      ? `<table class="sp-table"><thead>${head}</thead><tbody>${body}</tbody></table>`
      : '<div class="setup-hint">No session settings reported by the server.</div>';
    for (const el of rootEl.querySelectorAll('[data-sp-key]')) {
      const row = model.rows.find((r) => r.key === el.dataset.spKey);
      ctx.syncControl(el, row.type === 'boolean' ? !!row.value : row.value);
      if (row.type === 'boolean') {
        el.addEventListener('change', () => {
          const reqId = ctx.newReq(el.dataset.fb, { el, revert: () => ctx.revertControl(el) });
          ctx.sendWs({ type: 'prefs:sessions:set', key: row.key, value: valueOf(row.type, el), reqId });
        });
        continue;
      }
      const btn = rootEl.querySelector('#sps-' + row.key);
      const status = rootEl.querySelector(`[data-fb-key="${el.dataset.fb}"]`);
      const g = ctx.formGroup('sessions:' + row.key, {
        fields: [el], save: btn, status,
        validate: () => (valueOf(row.type, el) === null ? 'Enter a number' : null),
        send: () => ctx.sendWs({ type: 'prefs:sessions:set', key: row.key, value: valueOf(row.type, el), reqId: `sp:${row.key}:${++seq}` }),
      });
      groups[row.key] = g;
      if (edits[row.key] !== undefined && edits[row.key] !== String(row.value)) g.setValues([edits[row.key]]);
    }
    ctx.fbRestore(rootEl);
    return model;
  }

  const api = { rowsOf, labelOf, valueOf, groupOfReq, render, LABELS };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.sessionsPane = api;
})(typeof window !== 'undefined' ? window : globalThis);
