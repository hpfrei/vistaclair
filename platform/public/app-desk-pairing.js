// === App + change session on one desk (Pro client module) ===
// Loads after apps.js. When an app's tab (TabHost kind `apps`, key = app name)
// and a CLI session that changes that app (TabHost kind `cli`; its settings
// carry `changeApp`, the stamp the launcher puts on every build / change
// session) are both open, the pair goes onto a desk named after the app, tiled.
// Core's desks do the work (provider.autoPlace: find or create the desk by
// name, move, tile, record the pair server-side so it happens once and a tab
// the owner moves or returns is never pulled back); this file only knows which
// CLI belongs to which app. It talks to core through window.tabHosts only.
// docs/apps-view.md "App and change session on one desk".
//
// The view switches to Desks only when this browser's own open action started
// it (apps.js calls userOpened(app) from openApp / openCli), not on a page load
// and not for another client's launch.
(function (root) {
  const OWN_OPEN_MS = 10 * 60 * 1000;   // a launch can wait on the Simple / Orchestrator form
  const RETRY_MS = 10 * 1000;           // an ask with no recorded outcome may be sent again

  function createAppDeskPairing(o) {
    const registry = o.registry;
    const now = o.now || Date.now;
    const opened = new Map();           // app -> when this browser opened it / its change tab
    const asked = new Map();            // group id -> when it was asked
    let timer = null;

    function userOpened(app) { if (app) opened.set(app, now()); }

    // The app a CLI tab changes: the launcher's stamp on the session settings.
    function appOf(cli, key) {
      const app = cli.meta?.(key)?.settings?.changeApp;
      return typeof app === 'string' && app ? app : null;
    }

    function evaluate() {
      const desks = registry.desks();
      if (!desks || typeof desks.autoPlace !== 'function') return 0;
      const apps = registry.get('apps');
      const cli = registry.get('cli');
      if (!apps || !cli) return 0;
      let sent = 0;
      for (const key of cli.keys()) {
        // A temporary key cannot go on a desk; `rekey` brings the real one.
        if (key.startsWith('tab:') || !cli.canMove(key)) continue;
        const app = appOf(cli, key);
        if (!app || !apps.has(app) || !apps.canMove(app)) continue;
        const tabs = [
          { kind: 'apps', key: app, title: apps.get(app)?.title || app },
          { kind: 'cli', key, title: cli.get(key)?.title || key },
        ];
        if (desks.isAutoPlaced(app, tabs)) continue;
        const id = `${app}\u0000${key}`;
        if (asked.has(id) && now() - asked.get(id) < RETRY_MS) continue;
        asked.set(id, now());
        const mark = opened.get(app);
        const own = mark != null && now() - mark < OWN_OPEN_MS;
        if (desks.autoPlace(app, tabs, { show: own })) { sent++; if (own) opened.delete(app); }
      }
      return sent;
    }

    function schedule() {
      if (timer) return;
      timer = setTimeout(() => { timer = null; evaluate(); }, 0);
    }

    const off = registry.on((ev) => {
      if (ev.type === 'busy') return;
      if (ev.kind && ev.kind !== 'cli' && ev.kind !== 'apps') return;
      schedule();
    });
    schedule();

    return { userOpened, evaluate, destroy() { off(); clearTimeout(timer); } };
  }

  root.createAppDeskPairing = createAppDeskPairing;
  if (root.tabHosts) root.appDeskPairing = createAppDeskPairing({ registry: root.tabHosts });
})(typeof window !== 'undefined' ? window : globalThis);
