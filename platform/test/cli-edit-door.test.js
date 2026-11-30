// The edit door: cli.edit from an app's own code, on a session method that
// allows one session per folder, is filed as a change request the owner
// approves; anywhere else it is today's launch, untouched. The platform never
// names a method: deps.orchestration.methodTraits(dir).oneSessionKind decides.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const cr = require('../src/apps/app-change-requests');

function harness({ apps = ['alpha', 'beta'], running = [], sdk = [], orchestration } = {}) {
  const dataHome = fs.mkdtempSync(path.join(os.tmpdir(), 'vc-door-'));
  const appsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vc-door-apps-'));
  const state = {
    running: new Set(running), sdk: new Set(sdk), submits: [], launches: [], broadcasts: [], traitDirs: [],
    sessions: new Map(apps.map((a) => [`cli-${a}`, { tabId: `app-${a}`, sessId: `sess-${a}` }])),
    appsDir,
  };
  state.orchestration = orchestration === undefined
    ? { methodTraits: (dir) => { state.traitDirs.push(dir); return { oneSessionKind: true }; } }
    : orchestration;
  cr.init({
    dataHome,
    proDir: dataHome,
    ...(state.orchestration ? { orchestration: state.orchestration } : {}),
    cliSessionManager: {
      get: (tabId) => (state.running.has(tabId) ? {
        running: true, tabId,
        ...(state.sdk.has(tabId) ? { submit: (text) => state.submits.push({ tabId, text }) } : {}),
      } : null),
      list: () => [...state.running].map((tabId) => ({ tabId, status: 'running', settings: {} })),
      getByInstanceId: (id) => {
        const s = state.sessions.get(id);
        return s ? { tabId: s.tabId, sessId: s.sessId, getSettings: () => ({}) } : null;
      },
      writeWhenReady: () => {},
    },
    appManager: {
      APPS_DIR: appsDir,
      list: () => apps.map((name) => ({ name })),
      readManifest: (name) => ({ name }),
    },
    launchChangeSession: (appName, params) => {
      state.launches.push({ appName, params });
      state.running.add(`app-${appName}`);
      return { tabId: `app-${appName}` };
    },
    broadcaster: { broadcast: (m) => state.broadcasts.push(m) },
    settings: { get: (k) => (k === 'changeRequestMaxDepth' ? 1 : undefined) },
    addExitHook: () => {},
  });
  state.cleanup = () => {
    fs.rmSync(dataHome, { recursive: true, force: true });
    fs.rmSync(appsDir, { recursive: true, force: true });
  };
  return state;
}

const spy = (ret = { tabId: 'x' }) => {
  const f = (...args) => { f.calls.push(args); return ret; };
  f.calls = [];
  return f;
};
const PARAMS = () => ({ action: 'extend', prompt: 'Add a dark mode.', autoSubmit: true });

test('on a one-session method the edit is filed, not launched', async (t) => {
  const h = harness();
  t.after(h.cleanup);
  const launch = spy();
  const answer = await cr.editDoor('alpha', PARAMS(), launch);
  assert.equal(launch.calls.length, 0);
  assert.equal(h.launches.length, 0);
  assert.equal(answer.filed, true);
  assert.equal(answer.state, 'pending');
  assert.equal(answer.targetBusy, false);
  assert.deepEqual(h.traitDirs, [path.join(h.appsDir, 'alpha')]);
  const rec = cr.list().find((r) => r.id === answer.id);
  assert.equal(rec.state, 'pending');
  assert.equal(rec.kind, 'edit');
  assert.equal(rec.to, 'alpha');
  assert.ok(h.broadcasts.some((m) => m.type === 'app:changeRequest:ask' && m.id === answer.id));
  // The shape of a cross-app request carries no `kind`.
  assert.equal('kind' in cr.publicShape({ id: 'x', state: 'pending' }), false);
});

test('nothing launches until the owner approves; a denial launches nothing and never relaunches', async (t) => {
  const h = harness();
  t.after(h.cleanup);
  assert.equal(typeof cr.approve, 'undefined');
  const a = await cr.editDoor('alpha', { ...PARAMS(), hidden: true }, spy());
  assert.equal(h.launches.length, 0);
  const res = cr.decide(a.id, { ok: true });
  assert.equal(res.state, 'done');
  assert.equal(h.launches.length, 1);
  assert.equal(h.launches[0].appName, 'alpha');
  assert.deepEqual(h.launches[0].params, { prompt: 'Add a dark mode.', autoSubmit: true, action: 'extend', hidden: true });
  assert.equal('changeRequest' in h.launches[0].params, false);
  const rec = cr.list().find((r) => r.id === a.id);
  assert.equal(rec.state, 'done');
  assert.equal(rec.summary, 'opened as a change session');

  const h2 = harness();
  t.after(h2.cleanup);
  const b = await cr.editDoor('alpha', PARAMS(), spy());
  assert.equal(cr.decide(b.id, { ok: false }).state, 'denied');
  assert.equal(h2.launches.length, 0);
  assert.equal(cr.list().find((r) => r.id === b.id).deliveredVia, 'none');
});

test('a running change session: busy, queued on approval, or injected', async (t) => {
  const h = harness({ running: ['app-alpha'], sdk: ['app-alpha'] });
  t.after(h.cleanup);
  const a = await cr.editDoor('alpha', PARAMS(), spy());
  assert.equal(a.targetBusy, true);
  assert.match(a.note, /change session open/);
  await assert.rejects(() => cr.editDoor('alpha', PARAMS(), spy()), /already has an edit waiting for the owner/);
  assert.equal(cr.decide(a.id, { ok: true }).state, 'queued');
  assert.equal(h.launches.length, 0);
  await assert.rejects(() => cr.editDoor('alpha', PARAMS(), spy()), /already has an edit waiting/);

  // A fresh request, injected into the running session.
  const h2 = harness({ running: ['app-alpha'], sdk: ['app-alpha'] });
  t.after(h2.cleanup);
  const b = await cr.editDoor('alpha', PARAMS(), spy());
  const res = cr.decide(b.id, { ok: true, mode: 'inject' });
  assert.equal(res.ok, true);
  assert.equal(h2.submits.length, 1);
  assert.equal(h2.submits[0].tabId, 'app-alpha');
  assert.equal(h2.submits[0].text, 'The owner approved this edit that the app asked for (cli.edit):\n\nAdd a dark mode.');
  assert.equal(h2.launches.length, 0);
  const rec = cr.list().find((r) => r.id === b.id);
  assert.equal(rec.state, 'done');
  assert.match(rec.summary, /^injected into the open session \(app-alpha\)$/);
  // Settled: a new edit may be filed again.
  assert.equal((await cr.editDoor('alpha', PARAMS(), spy())).filed, true);
});

test('where the method is not one-session, the launch is exactly today\'s', async (t) => {
  const cases = [
    ['oneSessionKind false', { methodTraits: () => ({ oneSessionKind: false }) }],
    ['no orchestration', null],
    ['no methodTraits', {}],
    ['methodTraits throws', { methodTraits: () => { throw new Error('boom'); } }],
  ];
  for (const [name, orchestration] of cases) {
    const h = harness({ orchestration });
    t.after(h.cleanup);
    const ret = { tabId: 'app-alpha' };
    const launch = spy(ret);
    const params = PARAMS();
    const got = await cr.editDoor('alpha', params, launch);
    assert.equal(got, ret, name);
    assert.equal(launch.calls.length, 1, name);
    assert.equal(launch.calls[0][0], 'alpha', name);
    assert.strictEqual(launch.calls[0][1], params, name);
    assert.equal(cr.list().length, 0, name);
  }
});

test('an edit never takes part in the cross-app chain', async (t) => {
  for (const settleFirst of [false, true]) {
    const h = harness({ running: ['app-alpha'] });
    t.after(h.cleanup);
    const e = await cr.editDoor('alpha', PARAMS(), spy());
    if (settleFirst) assert.equal(cr.decide(e.id, { ok: true, mode: 'queue' }).state, 'queued');
    // alpha's change tab asks beta: neither the pending/queued edit of alpha nor
    // an edit "from" alpha makes it a second request or lengthens the chain.
    const r = cr.request({
      instanceId: 'cli-alpha', to: 'beta', prompt: 'Expose a tool.',
      interface: { kind: 'tool', name: 'reading' }, reason: 'r',
    });
    assert.ok(r.id, r.error);
    const rec = cr._internals.byId(r.id);
    assert.deepEqual(rec.chain, ['alpha', 'beta']);
    assert.equal('kind' in rec, false);
    // And done() without an id never picks the edit as "the" request of alpha.
    h.sessions.set('cli-alpha-tab', { tabId: 'app-alpha', sessId: 's' });
    assert.match(cr.done({ instanceId: 'cli-alpha-tab', id: e.id, summary: 'x' }).error, /is an edit the app asked for/);
  }
});

test('an empty prompt, or an uninstalled app, is refused under the door', async (t) => {
  const h = harness();
  t.after(h.cleanup);
  for (const prompt of [undefined, '', '   ', 7]) {
    await assert.rejects(() => cr.editDoor('alpha', { action: 'extend', prompt }, spy()), /cli\.edit needs a prompt here/);
  }
  await assert.rejects(() => cr.editDoor('ghost', PARAMS(), spy()), /no app named "ghost" is installed here/);
  assert.equal(cr.list().length, 0);
});
