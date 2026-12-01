/* New CLI dialog — the "+" menu's and Pro's "Change app" session picker.
 *
 * The server's New CLI ask (orchestration.askMode) carries formData.kind
 * 'new-cli' and formData.newCli; cli.js's ask overlay hands such a form here
 * instead of building the generic one. The dialog asks the session type (only
 * for a terminal: an SDK session comes with given.mode 'orchestrator'), an SDK
 * session's billing, an orchestrator's own model, and an optional routing
 * of model families to other models (the tab's modelMap, applied by the proxy
 * to the whole session or run). The engine is never asked: the server decides
 * it (given.engine — the Agent SDK panel, or a terminal by the fallback pref).
 * It answers with the same ids the generic form uses — mode, auth — plus
 * model and modelMap, and method when the server offers the session method
 * (newCli.methods, newCli.method preselected): a method with oneSessionKind is
 * always an orchestrator, so the Session type section is hidden for it.
 *
 * newCli.agyOrchestrator (when the server offers it) adds "neon" to the
 * orchestrator models: the orchestrator runs on agy (Antigravity) on the
 * Google AI subscription, never an API key. The Billing row stays, labelled
 * for the run's Claude workers and subagents. Start is blocked until agy is
 * signed in (newCli.agyOrchestrator.state, then dashboard.state.agyAuth as
 * agy-signin.js updates it); the row shows the state and, where it helps, the
 * "Sign in to Antigravity" button ([data-agy-signin]).
 *
 *   window.newCliDialog.render(newCli, { uid, onSubmit(answer), onCancel() })
 *     -> { el, focus() }
 *   window.newCliDialog.{ orchestratorOptions, agyBlock, methodState, oneKind, secondOptions, carryOverShown, answerOf, NEON }  (pure)
 *
 * newCli.running (a manual start in a directory that already has running
 * sessions: [{ tabId, title, kind, engine }]) adds a first block, "Already
 * running here": open a running one or start a separate one. The choice is
 * answered as { id: 'second', answer: <tabId> | 'separate' } and nothing is
 * preselected; an "open" answer launches nothing (the server returns the tab).
 *
 * newCli.carryOver ({ method, from, question }: the server's offer to carry an
 * earlier run's open work onto the board) adds a "Carry over" block, shown
 * while the selected method is the one that offers it: Yes / No, nothing
 * preselected, answered as { id: 'carryOver', answer: 'yes' | 'no' } before
 * the method entry, only when shown and chosen.
 */
(function () {
  'use strict';

  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const FAMILIES = ['fable', 'opus', 'sonnet', 'haiku'];
  const familyOf = (model) => FAMILIES.find(f => String(model || '').toLowerCase().includes(f)) || null;
  const ONE_M = 1000000;

  function fmtCtx(n) {
    if (!n) return '';
    if (n >= 950000) return `${+(n / 1048576).toFixed(1)}M`;
    return `${Math.round(n / 1000)}K`;
  }
  function fmtPrice(t) {
    const f = (v) => typeof v === 'number' ? `$${v % 1 === 0 ? v : v.toFixed(2)}` : null;
    const i = f(t.inputCostPerMTok), o = f(t.outputCostPerMTok);
    return i || o ? `${i || '$?'}/${o || '$?'}` : '';
  }
  function modelLabel(value, options) {
    const m = (options || []).find(o => o.value === value);
    if (m) return `${m.label} ${m.detail ? m.detail.replace(' context', '') : ''}`.trim();
    return value || '';
  }

  const NEON = 'neon';

  // The orchestrator models the dialog offers: the Claude ones, then neon.
  function orchestratorOptions(nc) {
    const list = [...((nc && nc.orchestratorModels) || [])];
    const agy = nc && nc.agyOrchestrator;
    if (agy && agy.value) list.push({ value: agy.value, label: agy.label || 'Neon', detail: agy.detail || '', engine: 'agy', available: true });
    return list;
  }

  // Why a neon orchestrator cannot start now, or null (agy signed in).
  function agyBlock(agyState) {
    switch (agyState) {
      case 'signed-in': return null;
      case 'keyring-locked': return { state: agyState, text: 'Antigravity: the server\'s keyring is locked, so agy cannot use its login. Unlock it on the server machine (log in to its desktop session).', signIn: false };
      case 'not-installed': return { state: agyState, text: 'Antigravity (agy) is not installed on this server: see Models → Gemini → Antigravity.', signIn: false };
      case 'signed-out': return { state: agyState, text: 'Antigravity is signed out.', signIn: true };
      default: return { state: agyState || 'unknown', text: 'Antigravity sign-in state unknown.', signIn: true };
    }
  }

  // The session method the dialog starts on: newCli.method if it names an offered
  // one, else the first; null when the server offers none (fewer than two).
  function methodState(nc) {
    const list = (nc && nc.methods) || [];
    if (!Array.isArray(list) || list.length < 2) return null;
    return list.some(m => m.name === nc.method) ? nc.method : list[0].name;
  }
  // Whether the named method is always an orchestrator.
  function oneKind(nc, name) {
    const m = ((nc && nc.methods) || []).find(x => x.name === name);
    return !!(m && m.oneSessionKind);
  }

  // The choices of the "Already running here" block: one per running session
  // (value = its tabId), then 'separate'; [] when nothing runs there.
  function secondOptions(nc) {
    const list = nc && nc.running;
    if (!Array.isArray(list) || !list.length) return [];
    const kindOf = (r) => `${r.kind === 'orchestrator' ? 'orchestrator' : 'simple'}, ${r.engine === 'sdk' ? 'Agent SDK' : 'terminal'}`;
    const opts = list.length === 1
      ? [{ value: list[0].tabId, label: 'Open the running one', detail: `${list[0].title || list[0].tabId} (${kindOf(list[0])})` }]
      : list.map(r => ({ value: r.tabId, label: `Open \u201c${r.title || r.tabId}\u201d (${kindOf(r)})` }));
    opts.push({ value: 'separate', label: 'Start a separate one' });
    return opts;
  }

  // Whether the "Carry over" block is shown: the server offered it and the selected method is the offering one.
  function carryOverShown(nc, state) {
    const c = nc && nc.carryOver;
    return !!(c && c.question && c.method && state && state.method === c.method);
  }

  // The form's answer from the dialog's state (labels: newCli.labels; nc: for the carry-over block).
  function answerOf(state, labels, nc) {
    const answer = [{ id: 'mode', question: 'Session type', answer: labels.mode[state.mode] }];
    if (state.engine === 'sdk' && state.auth) answer.push({ id: 'auth', question: 'Billing', answer: labels.auth[state.auth] });
    if (state.mode === 'orchestrator' && state.model) answer.push({ id: 'model', question: 'Orchestrator model', answer: state.model });
    const modelMap = {};
    for (const f of FAMILIES) if (state.map && state.map[f]) modelMap[f] = state.map[f];
    if (Object.keys(modelMap).length) answer.push({ id: 'modelMap', question: 'Model routing', answer: modelMap });
    if (state.second) answer.push({ id: 'second', question: 'Second start', answer: state.second });
    if (state.carry && carryOverShown(nc, state)) answer.push({ id: 'carryOver', question: 'Carry over', answer: state.carry });
    if (state.method) answer.push({ id: 'method', question: 'Method', answer: state.method });
    return answer;
  }

  function render(nc, { uid = 'ncd', onSubmit, onCancel } = {}) {
    nc = nc || {};
    const given = nc.given || {};
    const creds = nc.credentials || {};
    const labels = nc.labels || {
      mode: { simple: 'Simple CLI', orchestrator: 'Orchestrator CLI' },
      engine: { cli: 'CLI terminal', sdk: 'Agent SDK panel' },
      auth: { apikey: 'API key', subscription: 'Claude subscription' },
    };
    const orchModels = orchestratorOptions(nc);
    const targets = nc.remapTargets || [];
    const bothCreds = !!(creds.apiKey && creds.subscription);

    const state = {
      mode: given.mode || 'orchestrator',
      engine: given.engine || 'sdk',
      auth: given.auth || (bothCreds ? 'subscription' : nc.onlyAuth || null),
      model: nc.orchestratorModel || orchModels[0]?.value || null,
      method: methodState(nc),
      second: null,
      carry: null,
      remapOpen: false,
      map: { fable: '', opus: '', sonnet: '', haiku: '' },
    };

    const el = document.createElement('div');
    el.className = 'ncd';

    const seg = (name, items, current) => `
      <div class="ncd-seg" role="radiogroup">
        ${items.map(it => `
          <label class="ncd-seg-opt${it.disabled ? ' disabled' : ''}" title="${esc(it.title || '')}">
            <input type="radio" name="${uid}-${name}" value="${esc(it.value)}"${it.value === current ? ' checked' : ''}${it.disabled ? ' disabled' : ''}>
            <span>${esc(it.label)}${it.detail ? ` <em>${esc(it.detail)}</em>` : ''}</span>
          </label>`).join('')}
      </div>`;

    const card = (value, title, text, icon) => `
      <label class="ncd-card">
        <input type="radio" name="${uid}-mode" value="${value}"${state.mode === value ? ' checked' : ''}>
        <span class="ncd-card-icon" aria-hidden="true">${icon}</span>
        <span class="ncd-card-body">
          <span class="ncd-card-title">${esc(title)}</span>
          <span class="ncd-card-text">${esc(text)}</span>
        </span>
      </label>`;

    // Remap targets grouped by provider, Anthropic first.
    const groups = new Map();
    [...targets]
      .sort((a, b) => (a.providerKey === 'anthropic' ? 0 : 1) - (b.providerKey === 'anthropic' ? 0 : 1)
        || String(a.providerLabel || '').localeCompare(String(b.providerLabel || ''))
        || String(a.label).localeCompare(String(b.label)))
      .forEach(t => {
        const g = t.providerLabel || t.providerKey || 'Other';
        if (!groups.has(g)) groups.set(g, []);
        groups.get(g).push(t);
      });
    const targetOptions = [...groups].map(([g, list]) => `
      <optgroup label="${esc(g)}">
        ${list.map(t => {
          const bits = [fmtCtx(t.contextWindow), fmtPrice(t)].filter(Boolean).join(' · ');
          const dep = t.lifecycle === 'deprecated' ? ' (deprecated)' : '';
          return `<option value="${esc(t.name)}">${esc(t.label)}${dep}${bits ? ` — ${esc(bits)}` : ''}</option>`;
        }).join('')}
      </optgroup>`).join('');

    const secondOpts = secondOptions(nc);
    el.innerHTML = `
      ${secondOpts.length ? `
      <div class="ncd-section" data-section="second">
        <div class="ncd-label">Already running here</div>
        ${seg('second', secondOpts, state.second)}
      </div>` : ''}
      ${nc.carryOver && nc.carryOver.question ? `
      <div class="ncd-section" data-section="carry" hidden>
        <div class="ncd-label">Carry over</div>
        <div class="ncd-note">${esc(nc.carryOver.question)}</div>
        ${seg('carry', [{ value: 'yes', label: 'Yes' }, { value: 'no', label: 'No' }], state.carry)}
      </div>` : ''}
      ${state.method ? `
      <div class="ncd-section" data-section="method">
        <div class="ncd-label">Method</div>
        ${seg('method', nc.methods.map(m => ({ value: m.name, label: m.label || m.name, title: m.detail })), state.method)}
      </div>` : ''}
      ${given.mode ? '' : `
      <div class="ncd-section" data-section="mode">
        <div class="ncd-label">Session type</div>
        <div class="ncd-cards">
          ${card('orchestrator', 'Orchestrator', `Plans, delegates to workers (up to ${nc.maxWorkers || 5} at once; adjustable in its header), tracks a TODO. Never codes itself.`, '◇')}
          ${card('simple', 'Simple', 'One Claude Code session, as usual.', '▢')}
        </div>
      </div>`}
      <div class="ncd-rows">
        <div class="ncd-row" data-row="auth">
          <div class="ncd-label" data-auth-label>Billing</div>
          <div class="ncd-auth-slot"></div>
        </div>
        <div class="ncd-row" data-row="model">
          <div class="ncd-label">Orchestrator</div>
          ${seg('model', orchModels.map(m => ({ value: m.value, label: m.label, detail: m.detail ? m.detail.replace(' context', '') : '', disabled: m.available === false, title: m.engine === 'agy' ? 'The orchestrator on agy (Antigravity), Google AI subscription only' : m.available === false ? 'Needs a Claude credential' : m.value })), state.model)}
        </div>
        <div class="ncd-note" data-row="agy-note" hidden></div>
        <div class="ncd-note" data-row="model-note"></div>
      </div>
      <div class="ncd-remap">
        <button type="button" class="ncd-remap-toggle" aria-expanded="false">
          <span class="ncd-chev" aria-hidden="true">▸</span>
          <span class="ncd-remap-title">Route to other models</span>
          <span class="ncd-pill" data-pill>off</span>
        </button>
        <div class="ncd-remap-body" hidden>
          <div class="ncd-note ncd-remap-intro"></div>
          ${targets.length ? FAMILIES.map(f => `
          <div class="ncd-map-row" data-family="${f}">
            <div class="ncd-map-fam">
              <span class="ncd-fam-name">${f[0].toUpperCase() + f.slice(1)}</span>
              <span class="ncd-fam-use" data-use></span>
            </div>
            <select class="ncd-select" data-map="${f}">
              <option value="">No routing</option>
              ${targetOptions}
            </select>
            <div class="ncd-map-warn" data-warn hidden></div>
          </div>`).join('') : '<div class="ncd-note">No other model is usable: add a provider key on the Models page.</div>'}
          ${targets.length ? '<button type="button" class="ncd-link" data-reset>Clear all</button>' : ''}
        </div>
      </div>
      <div class="ncd-footer">
        <div class="ncd-summary" aria-live="polite"></div>
        <div class="ncd-actions">
          <button type="button" class="ncd-btn ncd-cancel">Cancel</button>
          <button type="button" class="ncd-btn ncd-open">Open</button>
        </div>
      </div>`;

    const $ = (sel) => el.querySelector(sel);
    const $$ = (sel) => [...el.querySelectorAll(sel)];

    function authSlot() {
      const slot = $('.ncd-auth-slot');
      if (bothCreds && !given.auth) {
        slot.innerHTML = seg('auth', [
          { value: 'subscription', label: 'Subscription', title: 'Your Claude Max/Pro plan, as a CLI terminal is' },
          { value: 'apikey', label: 'API key', title: 'Per token, to the Anthropic API key on the Models page' },
        ], state.auth);
      } else {
        const a = given.auth || nc.onlyAuth;
        slot.innerHTML = a
          ? `<span class="ncd-fixed">${esc(labels.auth[a] || a)}${given.auth ? '' : ' <em>the only Claude credential</em>'}</span>`
          : '<span class="ncd-fixed ncd-warn-text">No Claude credential: an API key on the Models page, or <button type="button" class="claude-signin-btn" data-claude-signin>Sign in to Claude</button></span>';
      }
    }
    authSlot();

    function orchFamily() { return state.mode === 'orchestrator' ? familyOf(state.model) : null; }
    function defaultFamily() { return familyOf(nc.defaultModel); }
    // Which context a family's sessions expect: [1m] aliases expect 1M.
    function expectsCtx(f) {
      if (f === orchFamily() && /\[1m\]/i.test(state.model || '')) return ONE_M;
      if (f === defaultFamily() && /\[1m\]/i.test(nc.defaultModel || '')) return ONE_M;
      return 200000;
    }
    function usesOf(f) {
      const u = [];
      if (state.mode === 'orchestrator') {
        if (f === orchFamily()) u.push('orchestrator');
        if (f === defaultFamily()) u.push('workers (default)');
        if (f === 'opus') u.push('coder subagents');
        if (f === 'sonnet') u.push('explorer subagents');
      } else if (f === defaultFamily()) u.push('this session');
      if (f === 'haiku') u.push('background calls');
      return u.length ? u.join(', ') : 'only if asked for';
    }

    // The agy sign-in state: the dashboard's live one (agy-signin.js), else the server's.
    function agyState() {
      const live = window.dashboard && window.dashboard.state && window.dashboard.state.agyAuth;
      return (live && live.state) || (nc.agyOrchestrator && nc.agyOrchestrator.state) || null;
    }
    const neon = () => state.mode === 'orchestrator' && state.model === NEON;
    const blocked = () => (neon() ? agyBlock(agyState()) : null);

    function update() {
      // Opening a running session launches nothing: the rest of the form is moot.
      const opening = !!state.second && state.second !== 'separate';
      for (const sel of ['.ncd-rows', '.ncd-remap', '[data-section="mode"]', '[data-section="method"]']) {
        const n = $(sel);
        if (n) n.style.opacity = opening ? '0.45' : '';
      }
      const carrySection = $('[data-section="carry"]');
      if (carrySection) carrySection.hidden = !carryOverShown(nc, state);
      const isOrch = state.mode === 'orchestrator';
      const modeSection = $('[data-section="mode"]');
      if (modeSection) modeSection.hidden = !!state.method && oneKind(nc, state.method);
      $('[data-row="auth"]').hidden = state.engine !== 'sdk';
      $('[data-row="model"]').hidden = !isOrch;
      // With neon the billing is the Claude workers' and subagents' only.
      $('[data-auth-label]').textContent = neon() ? 'Billing (Claude workers)' : 'Billing';
      const agyNote = $('[data-row="agy-note"]');
      agyNote.hidden = !neon();
      if (neon()) {
        const b = blocked();
        agyNote.innerHTML = `The orchestrator runs on agy (Antigravity) on your Google AI subscription only: no API key for agy.${state.engine === 'sdk' ? ' Billing above applies to the run\'s Claude workers and their subagents.' : ''}`
          + (b ? ` <span class="ncd-warn-text" data-agy-state="${esc(b.state)}">${esc(b.text)}${b.signIn ? ' <button type="button" class="claude-signin-btn" data-agy-signin>Sign in to Antigravity</button>' : ''} Start is blocked until agy is signed in.</span>` : '');
      }
      const note = $('[data-row="model-note"]');
      note.hidden = !isOrch;
      note.textContent = `Workers: as the orchestrator picks per task (Claude or neon), else ${nc.defaultModel || 'opus'} · coder subagents Opus · explorers Sonnet`;
      $('.ncd-remap-intro') && ($('.ncd-remap-intro').textContent = isOrch
        ? (neon()
          ? 'Applies to the run\'s Claude sessions — workers and their subagents; the neon orchestrator runs on agy. The proxy sends each family\'s requests to the model picked here; the sessions don\'t notice.'
          : 'Applies to the whole run — orchestrator, workers and their subagents. The proxy sends each family\'s requests to the model picked here; the sessions don\'t notice.')
        : 'Applies to this session and its subagents. The proxy sends each family\'s requests to the model picked here; the session doesn\'t notice.');
      let routed = 0;
      for (const f of FAMILIES) {
        const row = el.querySelector(`[data-family="${f}"]`);
        if (!row) continue;
        row.querySelector('[data-use]').textContent = usesOf(f);
        const t = targets.find(x => x.name === state.map[f]);
        row.classList.toggle('on', !!t);
        if (t) routed++;
        const warn = row.querySelector('[data-warn]');
        const w = [];
        if (t && t.providerKey !== 'anthropic') w.push(`Billed per token to ${t.providerLabel || t.providerKey}${state.engine === 'sdk' && state.auth === 'subscription' ? ', not your subscription' : ''}.`);
        if (t && t.contextWindow && t.contextWindow < expectsCtx(f) * 0.95) w.push(`Context ${fmtCtx(t.contextWindow)}, the session expects ${fmtCtx(expectsCtx(f))}.`);
        warn.hidden = !w.length;
        warn.textContent = w.join(' ');
      }
      const pill = $('[data-pill]');
      pill.textContent = routed ? `${routed} routed` : 'off';
      pill.classList.toggle('on', routed > 0);

      const parts = [isOrch ? 'Orchestrator' : 'Simple', state.engine === 'sdk' ? 'SDK panel' : 'Terminal'];
      if (neon()) {
        parts.push('Neon on Google subscription');
        if (state.engine === 'sdk' && state.auth) parts.push(`Claude workers: ${state.auth === 'apikey' ? 'API key' : 'subscription'}`);
      } else {
        if (state.engine === 'sdk' && state.auth) parts.push(state.auth === 'apikey' ? 'API key' : 'subscription');
        if (isOrch && state.model) parts.push(modelLabel(state.model, orchModels));
      }
      if (routed) parts.push(`${routed} routed`);
      $('.ncd-summary').textContent = parts.join(' · ');
      const open = $('.ncd-open');
      open.disabled = !!blocked();
      open.title = blocked() ? 'Sign in to Antigravity first' : '';
    }

    // A sign-in elsewhere (the modal) unblocks the dialog while it is open.
    // (Once drawn and then taken off the page, it stops listening.)
    let shown = false;
    const onAgy = () => {
      if (el.isConnected) shown = true;
      else if (shown || done) { document.removeEventListener('agy-auth:state', onAgy); return; }
      update();
    };
    document.addEventListener('agy-auth:state', onAgy);

    el.addEventListener('change', (e) => {
      const t = e.target;
      if (t.name === `${uid}-second`) state.second = t.value;
      else if (t.name === `${uid}-carry`) state.carry = t.value;
      else if (t.name === `${uid}-method`) {
        state.method = t.value;
        if (oneKind(nc, t.value)) {
          state.mode = 'orchestrator';
          const orch = $(`input[name="${uid}-mode"][value="orchestrator"]`);
          if (orch) orch.checked = true;
        }
      } else if (t.name === `${uid}-mode`) state.mode = t.value;
      else if (t.name === `${uid}-auth`) state.auth = t.value;
      else if (t.name === `${uid}-model`) state.model = t.value;
      else if (t.dataset.map) state.map[t.dataset.map] = t.value;
      update();
    });

    const toggle = $('.ncd-remap-toggle');
    toggle.addEventListener('click', () => {
      state.remapOpen = !state.remapOpen;
      toggle.setAttribute('aria-expanded', String(state.remapOpen));
      el.classList.toggle('remap-open', state.remapOpen);
      $('.ncd-remap-body').hidden = !state.remapOpen;
    });
    $('[data-reset]')?.addEventListener('click', () => {
      for (const f of FAMILIES) state.map[f] = '';
      $$('[data-map]').forEach(s => { s.value = ''; });
      update();
    });

    let done = false;
    function submit() {
      if (done || blocked()) return;
      done = true;
      document.removeEventListener('agy-auth:state', onAgy);
      onSubmit && onSubmit(answerOf(state, labels, nc));
    }
    function cancel() {
      if (done) return;
      done = true;
      document.removeEventListener('agy-auth:state', onAgy);
      onCancel && onCancel();
    }
    $('.ncd-open').addEventListener('click', submit);
    $('.ncd-cancel').addEventListener('click', cancel);
    el.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') { e.preventDefault(); cancel(); }
      else if (e.key === 'Enter' && !e.shiftKey && e.target.tagName !== 'SELECT' && !e.target.closest('button')) { e.preventDefault(); submit(); }
    });

    update();
    return { el, focus: () => $('.ncd-open').focus() };
  }

  window.newCliDialog = { render, orchestratorOptions, agyBlock, methodState, oneKind, secondOptions, carryOverShown, answerOf, NEON };
})();
