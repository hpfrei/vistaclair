// === Spend & Permissions admin UI (Pro client module) ===
// Loads after apps.js. Owns everything the platform admin sees about spend:
//   • the header mode pill (Local / Deployed) with its reason + override
//   • the per-app limits panel (mountPolicy: one profile — preset, caps, grants
//     grid, ledger breakdown), drawn inside the cogwheel's Access & limits tab
//   • the Spend overview (every app in one table, host policy, unit prices)
//   • the apps-table spend cell
// All data comes from the server's spend-admin views over the 'app:spend:*'
// messages; nothing here is computed from app GUIs.
(function () {
  'use strict';

  let modalClose = null;   // closes the open spend modal (openModal)
  const S = { mode: null, meta: {}, alerts: [], onApp: null, onOverview: null, onSaved: null, onError: null };
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const send = (m) => window.dashboard && window.dashboard.sendWs(m);
  const toast = (o) => window.dashboard && window.dashboard.showToast && window.dashboard.showToast(o);
  const isUnl = (v) => v === 'unlimited' || v === undefined || v === null;
  const fmtCap = (v) => (isUnl(v) ? '∞' : Number(v).toLocaleString());
  const fmtMB = (b) => (b == null ? '–' : `${Math.abs(b / 1e6) >= 100 ? Math.round(b / 1e6) : +(b / 1e6).toFixed(1)} MB`);
  const cr = (n) => `${Math.round(Number(n) || 0).toLocaleString()} cr`;
  const usd = (u) => `$${(Number(u) || 0).toFixed(2)}`;
  const PRESET_LABEL = { unlimited: 'Unlimited', metered: 'Metered', budgeted: 'Budgeted', locked: 'Locked', custom: 'Custom' };
  const PRESET_DESC = {
    unlimited: 'Everything passes. No identity, no meter keys, no caps. Spend is still recorded.',
    metered: 'Caps per app and per user in credits; spend without a known user is capped at zero.',
    budgeted: 'The same caps as Metered, but spend with no known user draws on the same pool instead of being refused.',
    locked: 'Locked — every metered call fails until you change this.',
    custom: 'Set every cap, rate and alert yourself.',
  };
  const COST_BADGE = { free: 'free', metered: 'metered', external: 'own keys' };

  // --- messages ---------------------------------------------------------------

  function onMessage(msg) {
    switch (msg.type) {
      case 'app:spend:mode': S.mode = msg; renderPill(); break;
      case 'app:spend:app': if (S.onApp) S.onApp(msg); break;
      case 'app:spend:overview': if (S.onOverview) S.onOverview(msg); break;
      case 'app:spend:saved': if (S.onSaved) S.onSaved(msg.appName); break;
      case 'app:spend:error': if (S.onError) S.onError(msg); else toast({ title: 'Spend policy', body: msg.error, level: 'error' }); break;
      case 'app:spend:changed': send({ type: 'app:grid:meta' }); break;
      case 'app:spend:alert': onAlert(msg); break;
    }
  }
  function onGridMeta(spend) { S.meta = spend || {}; }

  function onAlert(ev) {
    // The envelope arrives as type 'app:spend:alert' with the alert kind in
    // `kind`; normalize back to the kind-in-`type` shape this renderer uses.
    ev = { ...ev, type: ev.kind || ev.type };
    S.alerts.unshift(ev);
    if (S.alerts.length > 50) S.alerts.length = 50;
    const titles = { exhausted: 'Spend cap reached', threshold: 'Spend threshold', anomaly: 'Spend anomaly', unattributed: 'Unattributed spend', blocked: 'Call refused', 'storage-breach': 'Storage cap breached' };
    if (ev.type === 'blocked' && ev.code === 'E_RATE_LIMIT') return; // noisy; visible in the panel
    const body = ev.type === 'exhausted' ? `${ev.app}: ${ev.scope}${ev.bucket && ev.bucket !== '_app' ? ' ' + ev.bucket : ''} — metered calls now fail`
      : ev.type === 'threshold' ? `${ev.app}: ${ev.pct}% of today's cap used`
      : ev.type === 'anomaly' ? `${ev.app}: today ${usd(ev.todayUsd)} vs ${usd(ev.baselineUsd)} 7-day average`
      : ev.type === 'unattributed' ? `${ev.app}: ${ev.method} spent without a user (deployed mode)`
      : ev.type === 'storage-breach' ? `${ev.app}: +${Math.round((ev.deltaBytes || 0) / 1e6)} MB new storage today (cap ${ev.capMB} MB)${ev.paused ? ' — app locked' : ''}`
      : `${ev.app}: ${ev.method} → ${ev.code}`;
    toast({ title: titles[ev.type] || 'Spend', body, level: ev.type === 'exhausted' || ev.type === 'blocked' || ev.type === 'storage-breach' ? 'warning' : 'info', appName: ev.app });
    send({ type: 'app:grid:meta' });
  }

  // --- header pill ------------------------------------------------------------

  // The end result for apps that use the server default, in the pill's words,
  // and the apps that override it (their cogwheel, Access & limits).
  function hostProtected(m) { return m.hostProtected !== undefined ? !!m.hostProtected : (m.mode === 'deployed' && m.enforce !== false); }
  function plural(n, one, many) { return `${n} ${n === 1 ? one : many}`; }
  function pillInfo(m) {
    if (!m) return { text: 'Protection…', title: 'Loading the protection mode from the server', protectedHost: false, cls: 'spend-pill spend-pill-loading' };
    const prot = hostProtected(m);
    const ov = Array.isArray(m.overrides) ? m.overrides : [];
    // Only overrides that differ from the default are news: a protected server
    // lists its Local apps, an open one its Deployed apps.
    const odd = ov.filter((o) => (prot ? o.mode === 'local' : o.mode === 'deployed'));
    let text = prot ? 'Protected · limits on' : 'Open · no limits';
    if (odd.length) text += prot ? ` · ${plural(odd.length, 'app', 'apps')} open` : ` · ${plural(odd.length, 'app', 'apps')} protected`;
    let why;
    if (prot) why = 'The server is Deployed and limits are enforced: apps on the server default get their spend limits, and AI work for outside users is restricted to what the app declares.';
    else if (m.mode === 'deployed') why = 'The server is Deployed but "Enforce limits" is off: nothing is refused, only recorded, and outside-user AI is not restricted for apps on the server default.';
    else why = 'The server is Local: apps on the server default have no spend limits and outside-user AI is not restricted.';
    return { text, title: `${why} Click to change.`, protectedHost: prot, cls: `spend-pill ${prot ? 'spend-pill-protected' : 'spend-pill-open'}` };
  }

  function renderPill() {
    let pill = document.getElementById('spendModePill');
    if (!pill) {
      const actions = document.querySelector('.header-actions');
      if (!actions) return;
      pill = document.createElement('button');
      pill.id = 'spendModePill';
      pill.type = 'button';
      pill.addEventListener('click', showMode);
      const anchor = document.getElementById('restartServerBtn');
      if (anchor) actions.insertBefore(pill, anchor); else actions.appendChild(pill);
    }
    const info = pillInfo(S.mode);
    pill.className = info.cls;
    pill.innerHTML = `<span class="spend-pill-dot"></span>${esc(info.text)}`;
    pill.title = info.title;
  }

  // The server sends the mode when the page connects. If that message came
  // before this script was ready (or the socket was not open), ask again until
  // it is here — the pill never stays on a placeholder.
  let modeTries = 0;
  function askMode() {
    if (S.mode || modeTries >= 40) return;
    modeTries += 1;
    send({ type: 'app:spend:mode' });
    setTimeout(askMode, 2000);
  }

  // --- modal scaffold ---------------------------------------------------------

  function openModal(title, bodyHtml, { wide = false } = {}) {
    closeModal();
    document.querySelector('.spend-modal')?.remove();
    const overlay = document.createElement('div');
    overlay.className = `spend-modal app-menu-overlay${wide ? ' spend-modal-wide' : ''}`;
    overlay.innerHTML = `<div class="app-menu spend-menu">
      <div class="app-menu-header">
        <div class="app-menu-title"><span class="app-menu-name">${title}</span></div>
        <button class="app-menu-x" aria-label="Close"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg></button>
      </div>
      <div class="app-menu-body spend-body">${bodyHtml}</div>
    </div>`;
    const close = () => { if (modalClose === close) modalClose = null; overlay.classList.add('app-menu-closing'); setTimeout(() => overlay.remove(), 130); S.onApp = S.onOverview = S.onSaved = S.onError = null; document.removeEventListener('keydown', onKey); };
    const onKey = (e) => { if (e.key === 'Escape') close(); };
    overlay.addEventListener('click', (e) => { if (e.target === overlay) close(); });
    overlay.querySelector('.app-menu-x').addEventListener('click', close);
    document.addEventListener('keydown', onKey);
    document.body.appendChild(overlay);
    modalClose = close;
    return { el: overlay, body: overlay.querySelector('.spend-body'), close };
  }
  function closeModal() { if (modalClose) { const c = modalClose; modalClose = null; c(); } }

  // --- mode modal -------------------------------------------------------------

  const MODE_CARDS = [
    { v: 'auto', label: 'Auto', desc: () => 'The platform decides. It switches to Deployed when this server is paired as a slave peer, or any app is open to everyone or has a custom domain; otherwise Local.' },
    { v: 'local', label: 'Local', desc: () => 'Only you and people you trust use this server. No spend limits and no AI restriction for outside users, unless an app overrides it.' },
    { v: 'deployed', label: 'Deployed', desc: () => 'Strangers can reach this server. Apps get their spend limits, and AI work for outside users is limited to what each app declares.' },
  ];

  // Plain-words result for apps on the server default, and the apps that override it.
  function resultHtml(m, mode, enforce) {
    const prot = mode === 'deployed' && enforce;
    const lines = [prot
      ? '<b>Apps on the server default are protected:</b> their spend limits apply and AI work for outside users is restricted.'
      : `<b>Apps on the server default are open:</b> no spend limits${mode === 'deployed' ? ' (nothing is refused, only recorded)' : ''} and no restriction on AI work for outside users.`];
    const ov = Array.isArray(m.overrides) ? m.overrides : [];
    if (ov.length) lines.push(`<b>Overrides:</b> ${ov.map((o) => `${esc(o.app)} (${o.mode === 'deployed' ? 'protected' : 'open'})`).join(', ')}.`);
    else lines.push('No app overrides this.');
    return lines.map((l) => `<div class="spend-result-line">${l}</div>`).join('');
  }

  function showMode() {
    if (!S.mode) send({ type: 'app:spend:mode' });
    const m = S.mode || { mode: 'local', auto: 'local', reason: 'Waiting for the server…', override: null, enforce: true, overrides: [] };
    const { body, close } = openModal('Protection of apps');
    let override = m.override || 'auto';
    let enforce = m.enforce !== false;
    const render = () => {
      const shownMode = override === 'auto' ? m.auto : override;
      body.innerHTML = `
      <div class="spend-section spend-result" id="spendModeResult">${resultHtml(m, shownMode, enforce)}</div>
      <div class="spend-section">
        <div class="app-menu-item-label">Server default</div>
        <div class="spend-hint">What apps use when they have no setting of their own.</div>
        <div class="spend-opt-cards">
          ${MODE_CARDS.map((c) => `<button type="button" class="spend-opt-card${override === c.v ? ' is-active' : ''}" data-override="${c.v}">
            <span class="spend-opt-title">${c.label}${c.v === 'auto' ? ` <span class="spend-opt-now">now ${m.auto === 'deployed' ? 'Deployed' : 'Local'}</span>` : ''}</span>
            <span class="spend-opt-desc">${esc(c.desc())}</span>
            ${c.v === 'auto' ? `<span class="spend-opt-why">Detected: ${esc(m.reason || 'nothing detected')}.</span>` : ''}
          </button>`).join('')}
        </div>
      </div>
      <div class="spend-section">
        <label class="app-menu-toggle-row">
          <span class="app-menu-item-text"><span class="app-menu-item-label">Enforce limits</span><span class="app-menu-item-desc spend-wrap">On: protected apps are actually limited. Off: nothing is refused, decisions are only recorded as "would have blocked", and the outside-user AI restriction is lifted too for apps on the server default. Use it to review limits before switching them on.</span></span>
          <span class="app-menu-switch"><input type="checkbox" id="spendEnforce" ${enforce ? 'checked' : ''}><span class="app-menu-switch-track"><span class="app-menu-switch-thumb"></span></span></span>
        </label>
      </div>
      <div class="spend-section spend-hint">Each app can override this in its cogwheel → <b>Access &amp; limits</b>.</div>
      <div class="spend-section"><button class="va-save spend-save">Save</button> <span class="spend-status"></span></div>`;
      body.querySelectorAll('[data-override]').forEach((b) => b.addEventListener('click', () => { override = b.dataset.override; render(); }));
      body.querySelector('#spendEnforce').addEventListener('change', (e) => { enforce = e.target.checked; body.querySelector('#spendModeResult').innerHTML = resultHtml(m, override === 'auto' ? m.auto : override, enforce); });
      body.querySelector('.spend-save').addEventListener('click', () => {
        send({ type: 'app:spend:mode', override, enforce });
        body.querySelector('.spend-status').textContent = 'Saved.';
        setTimeout(close, 500);
      });
    };
    render();
  }

  // --- per-app limits ---------------------------------------------------------

  function clone(x) { return JSON.parse(JSON.stringify(x)); }

  // The cogwheel's Access & limits tab (apps.js) is where an app's limits live;
  // the Spend overview rows open it. Without the apps module (a page that loads
  // only this file) a standalone modal mounts the same panel.
  function showPolicy(name) {
    if (window.appsModule?.openAppSettings) {
      closeModal();
      window.appsModule.openAppSettings(name, 'access');
      return;
    }
    const { body } = openModal(`${esc(name)} · Limits`, '', { wide: true });
    mountPolicy(name, body);
  }

  // The per-app limits panel: ONE profile per app (preset, caps, rate), then
  // the per-user overrides, storage cap, alert thresholds, the permissions grid
  // and the ledger. Everything is drawn from one `app:spend:get` payload and
  // saved as one draft (`app:spend:set`), so apps.js never re-implements it.
  //   body             the container for the limits half
  //   opts.embedded    drawn inside the Access & limits tab: the Advanced half
  //                    goes to opts.advanced (an element of the host's fold)
  //                    instead of below the limits
  //   opts.advanced    the element for overrides / storage / alerts /
  //                    permissions / ledger
  //   opts.onApp(P)    called with every payload (first load and after each
  //                    save or protection change): the host draws its card and
  //                    manifest from the same request
  //   opts.onError(m)  called with an app:spend:error
  // Returns a detach function that drops the message hooks.
  function mountPolicy(name, body, opts = {}) {
    body.classList.add('spend-body');
    // Two halves: the limits (lim) and the Advanced sections (adv). Embedded,
    // the host supplies adv; otherwise both live in body.
    let lim = body;
    let adv = opts.advanced || null;
    if (!adv) { body.innerHTML = '<div data-spend="lim"></div><div data-spend="adv"></div>'; lim = body.firstChild; adv = body.lastChild; }
    lim.innerHTML = '<div class="app-menu-item-desc">Loading…</div>';
    let P = null;            // server payload
    let draft = null;        // the profile being edited (null = what the server has)
    let dirty = false;
    let status = { text: '', cls: '' };

    S.onApp = (payload) => {
      if (payload.app !== name) return;
      P = payload;
      if (!dirty) draft = null;      // an unsaved draft survives a refresh; Discard drops it
      render();
      if (opts.onApp) opts.onApp(P);
    };
    S.onSaved = (app) => {
      if (app !== name) return;
      draft = null; dirty = false;
      setStatus('Saved.', 'va-ok');
      send({ type: 'app:grid:meta' });
    };
    S.onError = (msg) => {
      if (opts.onError) opts.onError(msg);
      if (lim.querySelector('.spend-status') || adv.querySelector('.spend-status')) setStatus(msg.error, 'va-err');
      else toast({ title: 'Spend policy', body: msg.error, level: 'error' });
    };
    send({ type: 'app:spend:get', name });

    const setStatus = (text, cls) => {
      status = { text, cls: cls || '' };
      for (const root of [lim, adv]) root.querySelectorAll('.spend-status').forEach((el) => { el.textContent = text; el.className = `spend-status${cls ? ' ' + cls : ''}`; });
    };
    // The profile shown: the draft while editing, else what applies now.
    const shown = () => draft || P.now;
    const editing = () => {
      if (!draft) {
        draft = clone(P.now);
        for (const k of ['sources', 'app', 'mode', 'migrated', 'manifestError', 'adminError', 'paused']) delete draft[k];
        draft.grants = clone(P.now.grants || {});
      }
      return draft;
    };
    const markEdited = () => {
      dirty = true;
      setStatus('unsaved changes', 'dirty');
      for (const root of [lim, adv]) root.querySelectorAll('.spend-discard').forEach((b) => { b.disabled = false; });
    };

    const saveBar = () => `<div class="spend-section spend-savebar">
        <button class="va-save spend-save">Save limits</button>
        <button class="setup-btn spend-discard" ${dirty ? '' : 'disabled'}>Discard changes</button>
        <button class="setup-btn spend-clear" title="Remove every setting you made for this app — the manifest request or the platform default applies again">Clear my settings</button>
        <span class="spend-status"></span>
      </div>`;

    function render() {
      const eff = P.now;
      const prof = shown();
      const src = draft ? 'your draft' : ({ admin: 'set by you', manifest: 'requested by the app manifest', default: 'platform default', host: 'host policy' }[eff.sources.profile] || eff.sources.profile);
      const enforced = !!(P.protection && P.protection.protected);
      const sum = P.summary;
      const capsOn = prof.preset === 'metered' || prof.preset === 'custom';
      const capInput = (id, v) => `<input type="text" class="spend-cap" data-cap="${id}" value="${isUnl(v) ? '' : esc(v)}" placeholder="∞" ${capsOn ? '' : 'disabled'}>`;
      lim.innerHTML = `
        <div class="spend-section">
          <div class="spend-effective">In force now: <b>${PRESET_LABEL[eff.preset]}</b> · ${src}</div>
          <div class="app-menu-item-desc" style="margin-top:4px">${enforced
            ? 'This app is <b>Deployed</b>: these limits are enforced.'
            : `This app is <b>Local</b>: these limits are only recorded (spend is counted, nothing is refused).${P.enforce === false && P.mode === 'deployed' ? ' The server is in observe-only mode.' : ''}`}</div>
          ${eff.migrated && eff.sources.profile === 'admin' ? '<div class="app-config-warn" style="margin-top:8px">Kept <b>unlimited</b> when the spend policy feature arrived (previous behaviour). Review before the app is Deployed — saving any change clears this notice.</div>' : ''}
          ${P.status.state ? `<div class="spend-kv"><span>App today</span><b>${cr(P.status.state.app.day.spent)} / ${fmtCap(P.status.state.app.day.cap)}</b><span>App this month</span><b>${cr(P.status.state.app.month.spent)} / ${fmtCap(P.status.state.app.month.cap)}</b></div>` : ''}
        </div>
        <div class="spend-section">
          <div class="spend-presets">
            ${['unlimited', 'metered', 'locked', 'custom'].map((p) => `<button class="spend-preset spend-preset-${p}${prof.preset === p ? ' is-active' : ''}" data-preset="${p}" title="${esc(PRESET_DESC[p])}">${PRESET_LABEL[p]}</button>`).join('')}
          </div>
          <div class="app-menu-item-desc spend-preset-desc" style="margin:6px 0 10px">${esc(PRESET_DESC[prof.preset])}</div>
          <div class="spend-caps${capsOn ? '' : ' is-off'}">
            <div class="spend-caps-row"><span>App cap (credits)</span> day ${capInput('app.day', prof.caps.app.day)} month ${capInput('app.month', prof.caps.app.month)}</div>
            <div class="spend-caps-row"><span>Per user</span> day ${capInput('principal.day', prof.caps.principal.day)} month ${capInput('principal.month', prof.caps.principal.month)}</div>
            <div class="spend-caps-row"><span>Unattributed</span> day ${capInput('unattributed.day', prof.caps.unattributed.day)} month ${capInput('unattributed.month', prof.caps.unattributed.month)}</div>
            <div class="spend-caps-row"><span>Calls / minute</span> per user ${capInput('rate.principalPerMinute', prof.rate.principalPerMinute)} app ${capInput('rate.appPerMinute', prof.rate.appPerMinute)}</div>
          </div>
        </div>
        ${saveBar()}`;
      adv.innerHTML = `
        <div class="spend-section">
          <div class="app-menu-item-label">Per-user overrides</div>
          <textarea class="spend-overrides" placeholder="one per line: acct:42 = 500 / 5000  (day / month; blank = ∞)" ${capsOn ? '' : 'disabled'}>${esc(Object.entries(prof.overrides || {}).map(([k, v]) => `${k} = ${fmtCap(v.day)} / ${fmtCap(v.month)}`).join('\n'))}</textarea>
        </div>
        <div class="spend-section">
          <div class="spend-caps">
            <div class="spend-caps-row" title="New disk + database bytes per day (app dir without node_modules, measured hourly). Breach = alert, then lock — writes are never blocked mid-flight."><span>New storage / day (MB)</span> ${capInput('storage.dailyMB', (prof.storage || {}).dailyMB)}${P.storage && P.storage.measuredAt ? `<span class="spend-src" style="margin-left:8px">today ${fmtMB(P.storage.deltaBytes)} · total ${fmtMB(P.storage.bytes)}</span>` : ''}</div>
            <div class="spend-caps-row"><span>Alert at</span> ${capInput('alerts.appDayPct', prof.alerts.appDayPct)} % of the day cap · anomaly ×${capInput('alerts.anomalyFactor', prof.alerts.anomalyFactor)}</div>
          </div>
        </div>
        <div class="spend-section">
          <div class="app-menu-item-label">Permissions</div>
          <div class="app-menu-item-desc" style="margin:4px 0 8px">What the app advertises using (everything is available to it at runtime), what it costs you, and who may ever trigger it. Untick to revoke a capability for this app: it disappears from the app's server context and is refused on the Bridge (applies on restart); metered calls are also blocked live. Core services an app needs to boot cannot be revoked.</div>
          <div class="spend-grid-wrap"><table class="spend-table spend-grants"><thead><tr><th>Capability</th><th>Cost</th><th>Advertised</th><th>Audience</th><th>Allowed</th></tr></thead><tbody></tbody></table></div>
        </div>
        <div class="spend-section">
          <div class="app-menu-item-label">Spend (last ${sum.days} days)</div>
          <div class="spend-kv"><span>Today</span><b>${cr(sum.today.credits)} · ${usd(sum.today.costUsd)} · ${sum.today.calls} calls</b><span>This month</span><b>${cr(sum.month.credits)} · ${usd(sum.month.costUsd)}</b><span>${sum.days} days</span><b>${cr(sum.window.credits)} · ${usd(sum.window.costUsd)}</b></div>
          ${breakdown('By who', sum.byPrincipal, principalLabel)}
          ${breakdown('By method', sum.byMethod)}
          ${breakdown('By origin', sum.byOrigin)}
          ${Object.keys(sum.blocked).length ? `<div class="spend-blocked">Refused: ${Object.entries(sum.blocked).map(([k, v]) => `${esc(k)} ×${v}`).join(' · ')}</div>` : ''}
        </div>
        ${saveBar()}`;
      wire(lim);
      wire(adv);
      renderGrants();
      setStatus(status.text, status.cls);
    }

    function principalLabel(k) {
      if (k === '_app') return 'unattributed (app bucket)';
      if (k === 'owner') return 'you (owner)';
      return k;
    }
    function breakdown(title, map, label) {
      const rows = Object.entries(map || {}).sort((a, b) => b[1].costUsd - a[1].costUsd).slice(0, 8);
      if (!rows.length) return '';
      return `<div class="spend-breakdown"><div class="spend-breakdown-title">${title}</div>${rows.map(([k, t]) => `<div class="spend-row"><span>${esc(label ? label(k) : k)}</span><span>${t.calls} calls</span><b>${cr(t.costUsd * 1000)}${t.unpriced ? ' <i title="some calls had no unit price">unpriced</i>' : ''}</b></div>`).join('')}</div>`;
    }

    // The same wiring for both halves (each has its own save bar and cap inputs).
    function wire(root) {
      root.querySelectorAll('[data-preset]').forEach((b) => b.addEventListener('click', () => {
        editing().preset = b.dataset.preset;
        markEdited();
        render();
      }));
      root.querySelectorAll('.spend-cap').forEach((inp) => inp.addEventListener('change', () => {
        const v = inp.value.trim();
        const val = v === '' || v === '∞' ? 'unlimited' : Number(v);
        if (val !== 'unlimited' && !Number.isFinite(val)) { inp.classList.add('is-invalid'); setStatus(`"${v}" is not a number`, 'va-err'); return; }
        inp.classList.remove('is-invalid');
        const d = editing();
        if (d.preset !== 'metered') d.preset = 'custom';
        const [a, b] = inp.dataset.cap.split('.');
        if (a === 'rate' || a === 'alerts') d[a][b] = val;
        else if (a === 'storage') { d.storage = d.storage || {}; d.storage[b] = val; }
        else d.caps[a][b] = val;
        markEdited();
        syncPreset();
      }));
      root.querySelector('.spend-overrides')?.addEventListener('change', (e) => {
        const d = editing();
        d.overrides = {};
        for (const line of e.target.value.split('\n')) {
          const m = /^\s*([^=\s]+)\s*=\s*([^\/]*)\/?\s*(.*)$/.exec(line);
          if (!m) continue;
          const num = (x) => { const t = String(x).trim(); return t === '' || t === '∞' ? 'unlimited' : Number(t); };
          d.overrides[m[1]] = { day: num(m[2]), month: num(m[3]) };
        }
        markEdited();
      });
      root.querySelector('.spend-save')?.addEventListener('click', save);
      root.querySelector('.spend-discard')?.addEventListener('click', () => { draft = null; dirty = false; setStatus('', ''); render(); });
      root.querySelector('.spend-clear')?.addEventListener('click', () => {
        draft = null; dirty = false;
        setStatus('Saving…', '');
        send({ type: 'app:spend:set', name, policy: null });
      });
    }
    // A cap edit moves a non-metered preset to Custom: show it without a redraw
    // (a redraw would drop the focus of the field being tabbed through).
    function syncPreset() {
      const p = shown().preset;
      lim.querySelectorAll('[data-preset]').forEach((b) => b.classList.toggle('is-active', b.dataset.preset === p));
      const d = lim.querySelector('.spend-preset-desc');
      if (d) d.textContent = PRESET_DESC[p];
    }

    function renderGrants() {
      const tbody = adv.querySelector('.spend-grants tbody');
      const grants = (draft && draft.grants) || P.now.grants || {};
      const rows = P.capabilities.slice().sort((a, b) => (b.declared - a.declared) || (a.cost === 'metered' ? -1 : 1));
      tbody.innerHTML = rows.map((c) => `<tr class="${c.declared ? '' : 'is-undeclared'}">
        <td><b>${esc(c.title)}</b><div class="spend-methods">${c.methods.slice(0, 6).map((m) => `<code>${esc(m)}</code>`).join(' ')}${c.methods.length > 6 ? ' …' : ''}</div></td>
        <td><span class="spend-badge spend-badge-${c.cost}">${COST_BADGE[c.cost]}</span></td>
        <td>${c.legacy ? '<i title="no capabilities object in manifest.json — nothing advertised (everything is still available)">—</i>' : c.declared ? 'yes' : '—'}</td>
        <td>${c.audiences.join(', ')}</td>
        <td>${c.revocable ? `<input type="checkbox" data-grant="${esc(c.key)}" ${grants[c.key] === false ? '' : 'checked'} title="ctx.${esc((c.ctxMembers || []).join(', ctx.'))}">` : '<span class="spend-src" title="core service — apps need it to boot">always</span>'}</td>
      </tr>`).join('');
      tbody.querySelectorAll('[data-grant]').forEach((cb) => cb.addEventListener('change', () => {
        const d = editing();
        d.grants = d.grants || {};
        d.grants[cb.dataset.grant] = cb.checked;
        markEdited();
      }));
    }

    function save() {
      if (!draft) { setStatus('Nothing to save.', ''); return; }
      const policy = { profile: draft };
      if (P.admin && typeof P.admin.note === 'string') policy.note = P.admin.note;
      setStatus('Saving…', '');
      send({ type: 'app:spend:set', name, policy });
    }
    return () => { S.onApp = S.onSaved = S.onError = null; };
  }

  // --- overview ---------------------------------------------------------------

  function showOverview() {
    const { body } = openModal('Spend overview', '<div class="app-menu-item-desc">Loading…</div>', { wide: true });
    S.onOverview = (o) => {
      const m = o.mode;
      const rows = o.rows.slice().sort((a, b) => b.today.costUsd - a.today.costUsd || a.app.localeCompare(b.app));
      const hostProf = (mode) => o.host[mode];
      body.innerHTML = `
        <div class="spend-section">
          <div class="spend-effective">Mode: <b>${m.mode === 'deployed' ? 'Deployed' : 'Local'}</b> · ${esc(m.reason)}${m.override ? ' · pinned' : ''}${m.enforce === false ? ' · <b>observe only</b>' : ''} <button class="setup-btn spend-mode-btn" style="margin-left:8px">Change</button></div>
          ${m.reviewNotice ? '<div class="app-config-warn" style="margin-top:8px">Existing apps were kept <b>unlimited</b> in both modes when spend policies arrived — review the rows marked “migrated” before deploying. Platform-owned spend (below) gained a daily budget on upgrade; raise or remove it there. <button class="setup-btn spend-dismiss" style="margin-left:6px">Dismiss</button></div>' : ''}
        </div>
        <div class="spend-section">
          <div class="app-menu-item-label">Apps</div>
          <div class="spend-grid-wrap"><table class="spend-table spend-overview"><thead><tr><th>App</th><th>Limits</th><th>Protection</th><th>Today</th><th>Month</th><th>Cap / day</th><th>Refused</th><th>Spends on</th></tr></thead><tbody>
            ${rows.map((r) => `<tr data-app="${esc(r.app)}">
              <td><b>${esc(r.app)}</b>${r.access && r.access !== 'private' ? ` <span class="spend-pill-sub">${esc(r.access)}</span>` : ''}${r.migrated ? ' <span class="spend-pill-sub" title="kept unlimited on upgrade">migrated</span>' : ''}</td>
              <td><span class="spend-badge spend-badge-${r.preset}">${PRESET_LABEL[r.preset]}</span> <span class="spend-src">${r.source}</span>${r.protected ? '' : ' <span class="spend-src" title="This app is Local: the limits are recorded, nothing is refused">recorded only</span>'}</td>
              <td>${r.protected ? 'Deployed' : 'Local'}${r.appMode && r.appMode !== 'default' ? ' <span class="spend-src" title="You set this app to ' + esc(r.appMode) + '">set by you</span>' : ''}</td>
              <td>${cr(r.today.credits)}<div class="spend-src">${usd(r.today.costUsd)}</div></td>
              <td>${cr(r.month.credits)}<div class="spend-src">${usd(r.month.costUsd)}</div></td>
              <td>${fmtCap(r.appDayCap)}</td>
              <td>${Object.values(r.blocked).reduce((a, b) => a + b, 0) || ''}</td>
              <td>${r.metered.map((k) => `<code>${esc(k)}</code>`).join(' ')}${r.external ? ' <span class="spend-badge spend-badge-external" title="http.fetch with the app\'s own keys: the platform cannot price this">own keys</span>' : ''}</td>
            </tr>`).join('') || '<tr><td colspan="8">No apps.</td></tr>'}
          </tbody></table></div>
          <div class="app-menu-item-desc" style="margin-top:6px">Click a row to open that app's Access &amp; limits.</div>
        </div>
        <div class="spend-section">
          <div class="app-menu-item-label">Platform-owned spend (Horst, cron with no app, platform sessions)</div>
          <div class="app-menu-item-desc" style="margin:4px 0 8px">Horst's heartbeat, briefing and triage run with no user to bill, so this profile has no “per user” cap and no zero-attribution rule — one pool, spent with or without an identity. When it runs out, the calls are refused and you are told; your own CLI tabs are not affected.</div>
          <div class="spend-kv"><span>Today</span><b>${cr((o.hostSummary.today.credits || 0) + (o.platformSummary.today.credits || 0))}</b><span>This month</span><b>${cr((o.hostSummary.month.credits || 0) + (o.platformSummary.month.credits || 0))}</b></div>
          ${['local', 'deployed'].map((mode) => `
            <div class="spend-caps-row">${mode === 'local' ? 'Local' : 'Deployed'}: ${['unlimited', 'budgeted', 'locked'].map((p) => `<button class="spend-preset spend-preset-${p}${hostProf(mode).preset === p ? ' is-active' : ''}" data-host="${mode}" data-preset="${p}" title="${esc(PRESET_DESC[p])}">${PRESET_LABEL[p]}</button>`).join('')}
              ${hostProf(mode).preset === 'budgeted' ? `<span class="spend-src" style="margin-left:8px">Credits</span>
                <input type="text" class="spend-cap host-cap" data-host-cap="${mode}" data-span="day" value="${isUnl(hostProf(mode).caps.app.day) ? '' : esc(hostProf(mode).caps.app.day)}" placeholder="∞" title="per day" style="width:6em">
                <span class="spend-src">/ day</span>
                <input type="text" class="spend-cap host-cap" data-host-cap="${mode}" data-span="month" value="${isUnl(hostProf(mode).caps.app.month) ? '' : esc(hostProf(mode).caps.app.month)}" placeholder="∞" title="per month" style="width:6em">
                <span class="spend-src">/ month</span>` : ''}
            </div>`).join('')}
        </div>
        <div class="spend-section">
          <div class="app-menu-item-label">Unit prices (USD per unit)</div>
          <div class="app-menu-item-desc" style="margin:4px 0 8px">Provider list prices by default. Override any of them here; the ledger prices future calls with your value. LLM turns come from the Models page.</div>
          <div class="spend-grid-wrap"><table class="spend-table"><thead><tr><th>Method</th><th>Unit</th><th>Default</th><th>Yours</th></tr></thead><tbody>
            ${o.pricing.filter((r) => r.unit !== 'tokens').map((r) => `<tr><td><code>${esc(r.method)}</code></td><td>${esc(r.unitLabel)}</td><td>${r.source === 'admin' ? '' : (r.rate ?? '<i>unpriced</i>')}</td><td><input type="text" class="spend-cap spend-price" data-method="${esc(r.method)}" value="${o.host.unitPrices[r.method] != null ? esc(o.host.unitPrices[r.method]) : ''}" placeholder="default"></td></tr>`).join('')}
          </tbody></table></div>
          <div class="spend-kv" style="margin-top:8px">${o.examples.map((e) => `<span>${esc(e.label)}</span><b>${cr(e.credits)}</b>`).join('')}</div>
          <button class="va-save spend-prices-save" style="margin-top:8px">Save prices</button> <span class="spend-status"></span>
        </div>
        ${S.alerts.length ? `<div class="spend-section"><div class="app-menu-item-label">Recent alerts</div>${S.alerts.slice(0, 12).map((a) => `<div class="spend-row"><span>${new Date(a.at).toLocaleTimeString()}</span><span>${esc(a.app)}</span><b>${esc(a.type)}${a.code ? ' ' + esc(a.code) : ''}${a.method ? ' · ' + esc(a.method) : ''}</b></div>`).join('')}</div>` : ''}`;
      body.querySelector('.spend-mode-btn').addEventListener('click', showMode);
      body.querySelector('.spend-dismiss')?.addEventListener('click', () => send({ type: 'app:spend:host', reviewNotice: false }));
      body.querySelectorAll('tr[data-app]').forEach((tr) => tr.addEventListener('click', () => showPolicy(tr.dataset.app)));
      body.querySelectorAll('[data-host]').forEach((b) => b.addEventListener('click', () => {
        const host = { [b.dataset.host]: { preset: b.dataset.preset } };
        send({ type: 'app:spend:host', host });
      }));
      // A cap edit keeps the preset it belongs to; sending only the changed
      // span would reset the other one to the preset default.
      body.querySelectorAll('.host-cap').forEach((inp) => inp.addEventListener('change', () => {
        const mode = inp.dataset.hostCap;
        const read = (span) => {
          const el = body.querySelector(`.host-cap[data-host-cap="${mode}"][data-span="${span}"]`);
          const v = (el.value || '').trim();
          return v === '' ? 'unlimited' : Number(v);
        };
        send({ type: 'app:spend:host', host: { [mode]: { preset: 'budgeted', caps: { app: { day: read('day'), month: read('month') } } } } });
      }));
      body.querySelector('.spend-prices-save').addEventListener('click', () => {
        const unitPrices = {};
        body.querySelectorAll('.spend-price').forEach((inp) => { const v = inp.value.trim(); if (v !== '') unitPrices[inp.dataset.method] = Number(v); });
        send({ type: 'app:spend:host', unitPrices });
        body.querySelector('.spend-status').textContent = 'Saved.';
      });
    };
    send({ type: 'app:spend:overview' });
  }

  // --- hooks used by apps.js ----------------------------------------------------

  // Spend cell of the apps table (next to Disk / DB).
  function tile(name) {
    const s = S.meta[name];
    const unl = s && s.preset === 'unlimited';
    const value = s ? `${cr(s.today)}${!unl && !isUnl(s.cap) ? ` <small>/ ${fmtCap(s.cap)}</small>` : ''}` : '–';
    const storeLine = s && s.storageDelta != null
      ? `<span class="spend-tile-storage" title="New storage today${!isUnl(s.storageCapMB) ? ` (cap ${s.storageCapMB} MB/day)` : ''}">${s.storageDelta >= 0 ? '+' : ''}${fmtMB(s.storageDelta)}${!isUnl(s.storageCapMB) ? ` / ${esc(s.storageCapMB)} MB` : ''}</span>`
      : '';
    const title = s ? `Spend today · ${PRESET_LABEL[s.preset]} · ${cr(s.window)} last 30 days${s.blocked ? ` · ${s.blocked} refused` : ''} — click for the limits` : 'Spend limits';
    const cls = s ? (s.paused ? ' is-paused' : s.blocked ? ' is-blocked' : '') : ' is-empty';
    const lbl = !s ? 'spend' : s.paused ? 'spend · locked' : unl ? 'spend · ∞' : 'spend · today';
    return `<div class="is-link spend-tile${cls}" ${vcAct.attrs('click', 'spendAdmin.openFor', [name], { stop: true })} title="${esc(title)}">
      <span class="vc-lbl">${lbl}</span><span class="v">${value}</span>${storeLine}
    </div>`;
  }

  // Per-app entry from the apps table: the Access & limits tab of the app
  // settings modal when apps.js offers it, else the standalone panel.
  function openFor(name) { showPolicy(name); }

  window.spendAdmin = { pillInfo, onMessage, onGridMeta, showMode, showPolicy, mountPolicy, openFor, showOverview, tile, alerts: () => S.alerts };
  renderPill();
  setTimeout(askMode, 1500);
})();
