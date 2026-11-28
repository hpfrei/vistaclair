// === Setup header tab (platform client module) ===
// Loads after apps.js and horst-tab.js in the main dashboard page. Creates the
// top-level "Setup" header tab (right after Horst) + the #view-setup container.
// The Setup content (left nav + panes), the tab's status dot and issue badge,
// and `?setup=<pane>` live in apps.js (`appsModule.ensureSetup`, `showSetup`,
// `patchSetupBtn`); this file is only the host, the way horst-tab.js hosts
// the Horst iframe. Core's switchView() shows any [id^="view-"] +
// .header-tab[data-view] pair generically and calls the registered view callback.
(function () {
  'use strict';

  const headerTabs = document.getElementById('headerTabs');
  if (!headerTabs) return;

  // Tab: right after the Horst tab (horst-tab.js ran first), else before the
  // separator, else last.
  const tab = document.createElement('button');
  tab.className = 'header-tab header-tab-setup';
  tab.dataset.view = 'setup';
  tab.innerHTML = '<span class="setup-tab-dot"></span>Setup';
  const horstTab = headerTabs.querySelector('.header-tab[data-view="horst"]');
  const sep = headerTabs.querySelector('.header-tab-sep');
  if (horstTab) headerTabs.insertBefore(tab, horstTab.nextSibling);
  else if (sep) headerTabs.insertBefore(tab, sep);
  else headerTabs.appendChild(tab);

  // View container: filled by apps.js on the first show.
  const view = document.createElement('div');
  view.id = 'view-setup';
  view.className = 'hidden';
  view.style.display = 'none';
  const anchor = document.getElementById('view-horst') || document.getElementById('view-apps') || document.getElementById('view-directories');
  if (anchor?.nextSibling) anchor.parentNode.insertBefore(view, anchor.nextSibling);
  else if (anchor) anchor.parentNode.appendChild(view);
  else document.body.appendChild(view);

  // Phone: the header tabs are hidden, the "More" sheet (generic
  // .mobile-sheet-item[data-view] handling in core) carries Setup instead.
  const sheet = document.getElementById('mobileMore')?.querySelector('.mobile-sheet');
  if (sheet) {
    const item = document.createElement('button');
    item.className = 'mobile-sheet-item';
    item.dataset.view = 'setup';
    item.textContent = 'Setup';
    const sheetSep = sheet.querySelector('.mobile-sheet-sep');
    if (sheetSep) sheet.insertBefore(item, sheetSep);
    else sheet.appendChild(item);
  }

  // The view fills the space under the header like core's views; the panel
  // is the old modal's layout (left nav + pane) stretched to it.
  const style = document.createElement('style');
  style.textContent = `
    #view-setup { flex: 1; display: flex; flex-direction: column; min-height: 0; overflow: hidden; }
    #view-setup .alert-modal.setup-modal.setup-view {
      flex: 1; width: 100%; height: auto; min-height: 0; max-width: none !important; max-height: none;
      border-radius: 0; border: none; box-shadow: none;
    }
    #view-setup .setup-modal::before, #view-setup .setup-modal::after { display: none; }
    .setup-tab-dot {
      display: inline-block; width: 7px; height: 7px; border-radius: 50%;
      margin-right: 6px; vertical-align: 1px; background: var(--vc-faint, #8a8fa3);
    }
    .setup-tab-dot.ok { background: var(--vc-ok, #1a8a3a); }
    .setup-tab-dot.warn { background: var(--vcp-warn, #e0af68); }
    .setup-tab-dot.checking { animation: setup-tab-blink 1.2s ease-in-out infinite; }
    .setup-tab-badge {
      margin-left: 6px; font-size: 10px; line-height: 1; padding: 2px 6px; border-radius: 999px;
      background: var(--vcp-warn, #c07020); color: #fff;
    }
    @keyframes setup-tab-blink { 0%, 100% { opacity: 1; } 50% { opacity: .3; } }
  `;
  document.head.appendChild(style);

  // The tab is the old Setup button: on an account issue or a lapsed Unity
  // licence it opens on that pane (apps.js decides); the tab's click runs
  // before core's delegated switch, the view callback after it.
  tab.addEventListener('click', () => window.appsModule?.openSetupFromTab?.());

  // Leaving Setup with unsaved form-group changes asks once before the other
  // header tab opens (capture phase: core's delegated switch has not run yet).
  let leaving = false;
  headerTabs.addEventListener('click', (e) => {
    const t = e.target.closest ? e.target.closest('.header-tab[data-view]') : null;
    if (leaving || !t || t === tab || view.style.display === 'none') return;
    if (!window.appsModule?.setupHasDirty?.()) return;
    e.stopPropagation();
    e.preventDefault();
    window.appsModule.setupConfirmLeave().then((ok) => {
      if (!ok) return;
      leaving = true;
      try { t.click(); } finally { leaving = false; }
    });
  }, true);
  window.dashboard?.registerView?.('setup', () => window.appsModule?.ensureSetup?.());

  // apps.js already ran: paint the dot and badge, and open a ?setup=<pane> link.
  window.appsModule?.patchSetupBtn?.();
})();
