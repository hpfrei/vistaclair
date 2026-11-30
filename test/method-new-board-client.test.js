// The board view of a run of the session method "new" (public/method-new-board.js)
// and its one hook in public/sdk-panel.js (fetchRun): the render of a full run
// answer, the empty cases, text never markup, each owner action's request body,
// a refused action shown, and a run of another method leaving the panel as it is.
//
//   node --test test/method-new-board-client.test.js

const test = require('node:test');
const assert = require('node:assert');
const { makeDom, loadPublic } = require('./desks-fake-dom');

const EVIL = '<img src=x onerror=alert(1)>';

function walk(n, out = []) { for (const c of n.children) { out.push(c); walk(c, out); } return out; }
const textOf = (n) => n.textContent;
const byClass = (n, cls) => walk(n).filter((c) => c.classList.contains(cls));
const buttons = (n, label) => walk(n).filter((c) => c.tagName === 'BUTTON' && c.textContent === label);
const flush = async () => { for (let i = 0; i < 8; i++) await new Promise((r) => setImmediate(r)); };

function fullRun(over = {}) {
  return {
    runId: 'r1', method: 'new', orchestrator: 'o', todoText: '# board',
    board: {
      file: '/x/BOARD.md',
      rows: [
        { key: 'r-a', title: `Build the thing ${EVIL}`, owner: 'api', touches: ['src/a.js', 'src/b.js'], check: 'npm test', state: 'doing', task: `Do it ${EVIL}`, note: 'half done', at: 't' },
        { key: 'r-b', title: 'Second', owner: 'ui', touches: [], check: '', state: 'open', task: '', note: '', at: 't' },
      ],
      decisions: [{ key: 'd-1', text: 'Use sqlite', source: 'orchestrator', at: 't' }],
      items: [{ key: 'q-1', question: 'Which colour?', blocks: ['r-b'], at: 't' }],
      look: [{ row: 'r-old', what: 'check the margins', closedAt: '2026-11-30' }],
      note: 'the orchestrator note',
    },
    domains: [
      { name: 'api', area: 'the server side', files: ['src/a.js'], usedAt: 't', file: '/x/domains/api.md', entries: [
        { key: 'e-1', text: `entry ${EVIL}`, source: 'w1', at: 't', checkMe: true },
        { key: 'e-2', text: 'fine entry', source: 'w2', at: 't', checkMe: false },
      ] },
      { name: 'ui', area: '', files: [], usedAt: 't', file: '/x/domains/ui.md', entries: [] },
    ],
    workers: [
      { id: 'w1', name: 'w1', domain: 'api', row: 'r-a', context: { tokens: 142000, percent: 35 }, contextPeak: 180000, cost: 1.234, lastReport: { status: 'done', summary: 'it works', at: 't' } },
      { id: 'w2', name: 'w2', domain: null, row: null, context: null, cost: { usd: 0.05 }, lastReport: null },
    ],
    ...over,
  };
}

function setup({ answers = [] } = {}) {
  const { doc, El } = makeDom();
  const calls = [];
  const confirms = [];
  const fetchStub = async (url, opts = {}) => {
    calls.push({ url, opts });
    const a = typeof answers === 'function' ? answers(url, opts) : answers.shift();
    const status = a?.status || 200;
    return { ok: status >= 200 && status < 300, status, json: async () => { if (a?.throwJson) throw new Error('bad json'); return a?.body ?? {}; } };
  };
  const { window } = loadPublic(['method-new-board.js'], { doc, window: { confirm: (m) => { confirms.push(m); return true; } }, globals: { fetch: fetchStub } });
  const panelEl = doc.createElement('div');
  panelEl.append(doc.createElement('div'));
  const composer = doc.createElement('vc-composer');
  panelEl.append(composer);
  doc.body.append(panelEl);
  return { doc, window, panelEl, composer, calls, confirms, view: window.methodViews.new };
}

test('registers the view for its method', () => {
  const { view, window } = setup();
  assert.strictEqual(typeof view.render, 'function');
  assert.deepStrictEqual(Object.keys(window.methodViews), ['new']);
});

test('a full run: head counts, every section in order, rows, decisions, items, to-look-at, domains, sessions', () => {
  const { view, panelEl, composer } = setup();
  view.render(fullRun(), panelEl);
  const root = byClass(panelEl, 'mboard')[0];
  assert.ok(root, 'the board section is in the panel');
  assert.strictEqual(panelEl.children.indexOf(root), panelEl.children.indexOf(composer) - 1, 'right above the composer');
  assert.match(textOf(byClass(root, 'mboard-toggle')[0]), /Board · 2 open rows · 1 decision · 1 to look at · 2 domains/);
  const titles = byClass(root, 'mboard-sec-title').map(textOf);
  assert.deepStrictEqual(titles, ['Orchestrator note', 'Open rows', 'Decisions', 'Owner items', 'To look at', 'Domains', 'Sessions']);
  const t = textOf(root);
  for (const s of ['r-a', 'Second', 'touches src/a.js, src/b.js', 'check: npm test', 'half done', 'Use sqlite', 'from orchestrator', 'Which colour?', 'blocks r-b', 'check the margins', 'the server side', 'fine entry']) assert.ok(t.includes(s), s);
  assert.deepStrictEqual(byClass(root, 'mboard-checkme').map(textOf), ['check me'], 'one entry carries the mark');
  const table = walk(root).find((c) => c.tagName === 'TABLE');
  const rows = table.children.map((tr) => tr.children.map(textOf));
  assert.deepStrictEqual(rows[0], ['Session', 'Domain', 'Row', 'Context', 'Cost', 'Last report']);
  assert.deepStrictEqual(rows[1], ['w1', 'api', 'r-a', '142k (35%) · peak 180k', '$1.23', 'done: it works']);
  assert.deepStrictEqual(rows[2], ['w2', '—', '—', '—', '$0.050', '—']);
});

test('buttons: Edit/Close per row, Edit/Remove per decision, Remove per entry, Seen per to-look-at', () => {
  const { view, panelEl } = setup();
  view.render(fullRun(), panelEl);
  assert.strictEqual(buttons(panelEl, 'Edit').length, 3);
  assert.strictEqual(buttons(panelEl, 'Close').length, 2);
  assert.strictEqual(buttons(panelEl, 'Remove').length, 3, 'one decision + two entries');
  assert.strictEqual(buttons(panelEl, 'Seen').length, 1);
});

test('empty: no board, no domains, no workers each render without an error', () => {
  const { view, panelEl } = setup();
  view.render({ runId: 'r1', method: 'new', todoText: '(no board: this run\'s root has no launch directory)', board: null, domains: [], workers: [] }, panelEl);
  assert.match(textOf(panelEl), /no launch directory/);
  assert.match(textOf(panelEl), /No domains\./);
  assert.match(textOf(panelEl), /No sessions yet\./);
  view.render({ runId: 'r1', method: 'new', board: { rows: [], decisions: [], items: [], look: [], note: '' }, domains: [], workers: [] }, panelEl);
  const t = textOf(panelEl);
  for (const s of ['No open rows.', 'No decisions.', 'No owner items.', 'Nothing to look at.', 'No domains.', 'No sessions yet.']) assert.ok(t.includes(s), s);
  assert.match(textOf(byClass(panelEl, 'mboard-toggle')[0]), /Board · 0 open rows · 0 decisions · 0 domains/);
  view.render({ runId: 'r1', method: 'new' }, panelEl);   // an answer with none of the fields
  assert.strictEqual(byClass(panelEl, 'mboard').length, 1, 'one section, however often it is drawn');
});

test('untrusted text: markup in a row, an entry, a decision stays text; no img element exists', () => {
  const { view, panelEl, doc } = setup();
  const run = fullRun();
  run.board.decisions[0].text = EVIL;
  run.workers[0].lastReport.summary = EVIL;
  view.render(run, panelEl);
  assert.ok(textOf(panelEl).includes(EVIL), 'shown as written');
  assert.strictEqual(walk(doc.body).filter((c) => c.tagName === 'IMG').length, 0);
  assert.ok(walk(doc.body).every((c) => !c.innerHTML), 'no innerHTML was set anywhere');
  assert.ok(walk(doc.body).every((c) => !Object.keys(c.style).length), 'no inline style');
});

async function afterClick(ctx, btn) { btn.click(); await flush(); }
const okAnswers = (extra = []) => [{ body: { ok: true } }, { body: fullRun() }, ...extra];

test('actions: each builds its request body and re-reads the run', async () => {
  const cases = [
    ['Seen', null, { runId: 'r1', action: 'looked', key: 'r-old' }],
    ['Remove', 'decision', { runId: 'r1', action: 'remove_decision', key: 'd-1' }],
    ['Remove', 'entry', { runId: 'r1', action: 'remove_entry', domain: 'api', key: 'e-1' }],
  ];
  for (const [label, which, body] of cases) {
    const ctx = setup({ answers: okAnswers() });
    ctx.view.render(fullRun(), ctx.panelEl);
    const list = buttons(ctx.panelEl, label);
    await afterClick(ctx, which === 'entry' ? list[1] : list[0]);
    assert.strictEqual(ctx.calls[0].url, '/api/orchestration/method-action');
    assert.strictEqual(ctx.calls[0].opts.method, 'POST');
    assert.strictEqual(ctx.calls[0].opts.credentials, 'same-origin');
    assert.deepStrictEqual(JSON.parse(ctx.calls[0].opts.body), body);
    assert.strictEqual(ctx.calls[1].url, '/api/orchestration/run?runId=r1', 'the run is read again');
  }
});

test('actions: a row edit sends only the changed fields; Save without a change sends nothing', async () => {
  const ctx = setup({ answers: okAnswers() });
  ctx.view.render(fullRun(), ctx.panelEl);
  buttons(ctx.panelEl, 'Edit')[0].click();
  const inputs = walk(ctx.panelEl).filter((c) => c.classList.contains('mboard-input'));
  assert.deepStrictEqual(inputs.map((i) => i.value), [`Build the thing ${EVIL}`, 'api', 'src/a.js, src/b.js', 'npm test', 'doing', `Do it ${EVIL}`]);
  buttons(ctx.panelEl, 'Save')[0].click();
  await flush();
  assert.strictEqual(ctx.calls.length, 0, 'unchanged: no request');
  assert.strictEqual(buttons(ctx.panelEl, 'Save').length, 0, 'the editor closed');

  buttons(ctx.panelEl, 'Edit')[0].click();
  const ins = walk(ctx.panelEl).filter((c) => c.classList.contains('mboard-input'));
  ins[0].value = 'New title'; ins[2].value = 'src/a.js, src/c.js'; ins[4].value = 'blocked';
  await afterClick(ctx, buttons(ctx.panelEl, 'Save')[0]);
  assert.deepStrictEqual(JSON.parse(ctx.calls[0].opts.body), { runId: 'r1', action: 'row', key: 'r-a', title: 'New title', touches: ['src/a.js', 'src/c.js'], state: 'blocked' });
});

test('actions: close a row with and without a look text; edit a decision', async () => {
  let ctx = setup({ answers: okAnswers() });
  ctx.view.render(fullRun(), ctx.panelEl);
  buttons(ctx.panelEl, 'Close')[0].click();
  walk(ctx.panelEl).find((c) => c.classList.contains('mboard-input')).value = ' check the colours ';
  await afterClick(ctx, buttons(ctx.panelEl, 'Close row')[0]);
  assert.deepStrictEqual(JSON.parse(ctx.calls[0].opts.body), { runId: 'r1', action: 'close_row', key: 'r-a', look: 'check the colours' });

  ctx = setup({ answers: okAnswers() });
  ctx.view.render(fullRun(), ctx.panelEl);
  buttons(ctx.panelEl, 'Close')[1].click();
  await afterClick(ctx, buttons(ctx.panelEl, 'Close row')[0]);
  assert.deepStrictEqual(JSON.parse(ctx.calls[0].opts.body), { runId: 'r1', action: 'close_row', key: 'r-b' }, 'no look text: no look field');

  ctx = setup({ answers: okAnswers() });
  ctx.view.render(fullRun(), ctx.panelEl);
  buttons(ctx.panelEl, 'Edit')[2].click();
  walk(ctx.panelEl).find((c) => c.tagName === 'TEXTAREA' || (c.classList.contains('mboard-input') && c.value === 'Use sqlite')).value = 'Use postgres';
  await afterClick(ctx, buttons(ctx.panelEl, 'Save')[0]);
  assert.deepStrictEqual(JSON.parse(ctx.calls[0].opts.body), { runId: 'r1', action: 'decision', key: 'd-1', text: 'Use postgres' });
});

test('a removal asks first; a "no" sends nothing', async () => {
  const ctx = setup({ answers: okAnswers() });
  ctx.window.confirm = () => false;
  ctx.view.render(fullRun(), ctx.panelEl);
  buttons(ctx.panelEl, 'Remove')[0].click();
  await flush();
  assert.strictEqual(ctx.calls.length, 0);
});

test('a refused action shows the server\'s error text and keeps the editor; 401 and network failure too', async () => {
  const ctx = setup({ answers: [{ body: { error: 'title: too long (300 max)', op: 'row.put' } }, { body: fullRun() }, { status: 401, body: { error: 'unauthorized' } }, { body: fullRun() }, { throwJson: true, status: 502 }, { body: fullRun() }] });
  ctx.view.render(fullRun(), ctx.panelEl);
  const msg = byClass(ctx.panelEl, 'mboard-msg')[0];
  assert.ok(msg.classList.contains('hidden'));
  buttons(ctx.panelEl, 'Edit')[0].click();
  walk(ctx.panelEl).find((c) => c.classList.contains('mboard-input')).value = 'x';
  await afterClick(ctx, buttons(ctx.panelEl, 'Save')[0]);
  assert.strictEqual(msg.textContent, 'title: too long (300 max)');
  assert.ok(!msg.classList.contains('hidden'));
  assert.strictEqual(buttons(ctx.panelEl, 'Save').length, 1, 'the editor stays open with what was typed');
  await afterClick(ctx, buttons(ctx.panelEl, 'Save')[0]);
  assert.strictEqual(msg.textContent, 'unauthorized');
  await afterClick(ctx, buttons(ctx.panelEl, 'Save')[0]);
  assert.match(msg.textContent, /502/);
  buttons(ctx.panelEl, 'Cancel')[0].click();
  // a failing fetch: an error, no throw
  const ctx2 = setup({ answers: () => { throw new Error('offline'); } });
  ctx2.view.render(fullRun(), ctx2.panelEl);
  await afterClick(ctx2, buttons(ctx2.panelEl, 'Seen')[0]);
  assert.match(byClass(ctx2.panelEl, 'mboard-msg')[0].textContent, /offline/);
});

test('after an action the board shows the server\'s new state; a run that arrives while editing waits for the editor', async () => {
  const after = fullRun();
  after.board.look = [];
  const ctx = setup({ answers: [{ body: { ok: true } }, { body: after }] });
  ctx.view.render(fullRun(), ctx.panelEl);
  await afterClick(ctx, buttons(ctx.panelEl, 'Seen')[0]);
  assert.strictEqual(buttons(ctx.panelEl, 'Seen').length, 0);
  assert.match(textOf(ctx.panelEl), /Nothing to look at\./);

  buttons(ctx.panelEl, 'Edit')[0].click();
  const next = fullRun(); next.board.rows = [];
  ctx.view.render(next, ctx.panelEl);
  assert.strictEqual(buttons(ctx.panelEl, 'Save').length, 1, 'the open editor is not wiped');
  buttons(ctx.panelEl, 'Cancel')[0].click();
  assert.match(textOf(ctx.panelEl), /No open rows\./, 'the newest run shows once the editor closes');
});

test('the to-look-at list has no control that holds anything: only "Seen"', () => {
  const { view, panelEl } = setup();
  view.render(fullRun(), panelEl);
  const sec = byClass(panelEl, 'mboard-sec').find((s) => textOf(byClass(s, 'mboard-sec-title')[0]) === 'To look at');
  assert.deepStrictEqual(walk(sec).filter((c) => c.tagName === 'BUTTON').map(textOf), ['Seen']);
  assert.match(textOf(sec), /nothing waits on it/);
});

// ---- the hook in the panel's fetchRun ----------------------------------------

function panelWith(files, method) {
  const { doc } = makeDom();
  const dashboard = { sendWs() {}, state: {}, escHtml: String, renderMarkdown() {}, renderMarkdownDebounced() {}, cancelRenderDebounce() {}, registerModule() {}, _tabHooks: { onChange() {} }, isPhone: () => false };
  const run = { runId: 'r1', method, workers: [], board: { rows: [], decisions: [], items: [], look: [], note: '' }, domains: [] };
  const fetchStub = async () => ({ ok: true, status: 200, json: async () => run });
  const { window } = loadPublic(files, { doc, window: { dashboard }, globals: { fetch: fetchStub } });
  const panelEl = doc.createElement('div');
  panelEl.append(doc.createElement('vc-composer'));
  const applied = [];
  const fake = { runId: 'r1', tabId: 't1', panelEl, applyRun: (r) => applied.push(r) };
  window.sdkPanel._panels.set('t1', fake);
  return { window, fake, panelEl, applied, run, fetchRun: () => window.sdkPanel._Panel.prototype.fetchRun.call(fake) };
}

test('hook: a run of a method with a registered view gets its section; the panel applies the run first', async () => {
  const p = panelWith(['sdk-panel.js', 'method-new-board.js'], 'new');
  await p.fetchRun();
  assert.strictEqual(p.applied.length, 1);
  assert.strictEqual(byClass(p.panelEl, 'mboard').length, 1);
});

test('hook: a run of the current method (no view registered) leaves the panel exactly as it is', async () => {
  const withScript = panelWith(['sdk-panel.js', 'method-new-board.js'], 'current');
  const without = panelWith(['sdk-panel.js'], 'current');
  await withScript.fetchRun();
  await without.fetchRun();
  assert.strictEqual(withScript.applied.length, 1);
  assert.deepStrictEqual(withScript.panelEl.children.map((c) => c.tagName), without.panelEl.children.map((c) => c.tagName));
  assert.strictEqual(withScript.panelEl.children.length, 1);
  assert.strictEqual(walk(withScript.panelEl).length, 1, 'only the composer');
});

test('hook: without the view script a run of method new changes nothing in the panel; the hook names no method', async () => {
  const p = panelWith(['sdk-panel.js'], 'new');
  await p.fetchRun();
  assert.strictEqual(p.applied.length, 1);
  assert.strictEqual(p.panelEl.children.length, 1);
  const src = require('fs').readFileSync(require('path').join(__dirname, '..', 'public', 'sdk-panel.js'), 'utf8');
  assert.strictEqual((src.match(/methodViews/g) || []).length, 1, 'one hook');
});
