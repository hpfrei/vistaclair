// The board view of a run of the session method "new" (public/method-new-board.js)
// and its one hook in public/sdk-panel.js (fetchRun): the bar above the composer,
// the modal it opens (button, Esc, backdrop; an open editor is kept), the cards drawn
// from a full run answer, the empty cases, text never markup, each owner action's
// request body, a refused action shown, and a run of another method leaving the
// panel as it is.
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
      { id: 'w1', name: 'w1', domain: 'api', row: 'r-a', model: 'claude-sonnet-5-5', state: 'busy', context: { tokens: 142000, percent: 35 }, contextPeak: 180000, cost: 1.234, lastReport: { status: 'done', summary: 'it works', at: 't' } },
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

// The board opened from the bar: what is drawn is in the modal, in document.body.
function opened(ctx, run = fullRun()) {
  ctx.view.render(run, ctx.panelEl);
  byClass(ctx.panelEl, 'mboard-toggle')[0].click();
  return ctx.doc.body;
}

const keydown = (doc, key, extra = {}) => { for (const fn of (doc._listeners.keydown || []).slice()) fn({ key, ...extra }); };
const overlays = (doc) => byClass(doc.body, 'mboard-overlay');

test('registers the view for its method', () => {
  const { view, window } = setup();
  assert.strictEqual(typeof view.render, 'function');
  assert.deepStrictEqual(Object.keys(window.methodViews), ['new']);
});

test('the bar: one line of counts above the composer; no modal until it is clicked', () => {
  const ctx = setup();
  ctx.view.render(fullRun(), ctx.panelEl);
  const root = byClass(ctx.panelEl, 'mboard')[0];
  assert.ok(root, 'the bar is in the panel');
  assert.strictEqual(ctx.panelEl.children.indexOf(root), ctx.panelEl.children.indexOf(ctx.composer) - 1, 'right above the composer');
  const toggle = byClass(root, 'mboard-toggle')[0];
  assert.match(textOf(toggle), /Board · 2 open rows · 1 decision · 1 to look at · 2 domains/);
  assert.strictEqual(toggle.getAttribute('aria-expanded'), 'false');
  assert.strictEqual(overlays(ctx.doc).length, 0);
  assert.strictEqual(walk(root).length, 1, 'only the button: no card in the bar');
});

test('the modal opens from the bar, in the document, with a title bar naming the run and a close button', () => {
  const ctx = setup();
  const body = opened(ctx);
  assert.strictEqual(overlays(ctx.doc).length, 1);
  assert.strictEqual(overlays(ctx.doc)[0].parentNode, ctx.doc.body, 'a child of the body, not of the panel');
  assert.strictEqual(byClass(body, 'mboard-toggle')[0].getAttribute('aria-expanded'), 'true');
  assert.match(textOf(byClass(body, 'mboard-modal-title')[0]), /^Board · o$/);
  assert.strictEqual(byClass(body, 'mboard-modal')[0].getAttribute('role'), 'dialog');
  assert.strictEqual(byClass(body, 'mboard-close')[0].getAttribute('aria-label'), 'Close the board');
});

test('the modal closes by the × button and by Esc; a second open works', () => {
  const ctx = setup();
  const body = opened(ctx);
  byClass(body, 'mboard-close')[0].click();
  assert.strictEqual(overlays(ctx.doc).length, 0);
  assert.strictEqual((ctx.doc._listeners.keydown || []).length, 0, 'the Esc listener went with it');
  assert.strictEqual(byClass(ctx.panelEl, 'mboard-toggle')[0].getAttribute('aria-expanded'), 'false');
  byClass(ctx.panelEl, 'mboard-toggle')[0].click();
  assert.strictEqual(overlays(ctx.doc).length, 1);
  keydown(ctx.doc, 'a');
  assert.strictEqual(overlays(ctx.doc).length, 1, 'another key does nothing');
  keydown(ctx.doc, 'Escape', { isComposing: true });
  assert.strictEqual(overlays(ctx.doc).length, 1, 'an input method\'s Esc is left alone');
  keydown(ctx.doc, 'Escape');
  assert.strictEqual(overlays(ctx.doc).length, 0);
});

test('a click on the backdrop closes it; a click inside does not; with an editor open it does not close', () => {
  const ctx = setup();
  const body = opened(ctx);
  const overlay = overlays(ctx.doc)[0];
  overlay.dispatch('mousedown', { target: byClass(body, 'mboard-modal')[0] });
  assert.strictEqual(overlays(ctx.doc).length, 1, 'inside the modal');
  buttons(body, 'Edit')[0].click();
  overlay.dispatch('mousedown', { target: overlay });
  assert.strictEqual(overlays(ctx.doc).length, 1, 'a stray backdrop click does not lose the editor');
  assert.strictEqual(buttons(body, 'Save').length, 1);
  buttons(body, 'Cancel')[0].click();
  overlay.dispatch('mousedown', { target: overlay });
  assert.strictEqual(overlays(ctx.doc).length, 0, 'with no editor open the backdrop closes it');
});

test('Esc with an editor open closes the editor first, then the board', () => {
  const ctx = setup();
  const body = opened(ctx);
  buttons(body, 'Edit')[0].click();
  keydown(ctx.doc, 'Escape');
  assert.strictEqual(buttons(body, 'Save').length, 0);
  assert.strictEqual(overlays(ctx.doc).length, 1);
  keydown(ctx.doc, 'Escape');
  assert.strictEqual(overlays(ctx.doc).length, 0);
});

test('an open editor survives a re-render; the newest run shows once it closes; a closed board draws no cards', () => {
  const ctx = setup();
  const body = opened(ctx);
  buttons(body, 'Edit')[0].click();
  walk(body).find((c) => c.classList.contains('mboard-input')).value = 'typed';
  const next = fullRun(); next.board.rows = [];
  ctx.view.render(next, ctx.panelEl);
  assert.strictEqual(buttons(body, 'Save').length, 1);
  assert.strictEqual(walk(body).find((c) => c.classList.contains('mboard-input')).value, 'typed', 'what was typed is still there');
  assert.match(textOf(byClass(ctx.panelEl, 'mboard-toggle')[0]), /Board · 0 open rows/, 'the bar follows the newest run');
  buttons(body, 'Cancel')[0].click();
  assert.match(textOf(body), /No open rows\./);
  byClass(body, 'mboard-close')[0].click();
  assert.strictEqual(walk(ctx.doc.body).filter((c) => c.classList.contains('mboard-card')).length, 0, 'no card exists with the modal closed');
});

test('the modal goes with its panel: a render for a panel that left the document closes it', () => {
  const ctx = setup();
  opened(ctx);
  ctx.panelEl.remove();
  ctx.view.render(fullRun(), ctx.panelEl);
  assert.strictEqual(overlays(ctx.doc).length, 0);
});

test('a full run: groups in order, every card kind drawn from the fixture', () => {
  const ctx = setup();
  const body = opened(ctx);
  const titles = byClass(body, 'mboard-group-title').map(textOf);
  assert.deepStrictEqual(titles, ['Orchestrator', 'Open rows', 'Decisions', 'Domains', 'Sessions without an open row']);
  assert.strictEqual(byClass(body, 'mboard-card-orch').length, 1);
  assert.strictEqual(byClass(body, 'mboard-card-row').length, 2);
  assert.strictEqual(byClass(body, 'mboard-card-decision').length, 1);
  assert.strictEqual(byClass(body, 'mboard-card-domain').length, 2);
  // orchestrator card: note, owner items, to-look-at
  const orch = byClass(body, 'mboard-card-orch')[0];
  assert.deepStrictEqual(byClass(orch, 'mboard-clbl').map(textOf), ['Orchestrator note', 'Owner items · 1', 'To look at · 1', 'Tools · 0']);
  for (const t of ['the orchestrator note', 'q-1', 'Which colour?', 'blocks r-b', 'r-old', 'check the margins', 'closed 2026-11-30']) assert.ok(textOf(orch).includes(t), t);
  // row card
  const a = byClass(body, 'mboard-card-row')[0];
  for (const t of ['r-a', 'doing', 'Build the thing', 'api', 'src/a.js', 'src/b.js', 'npm test', 'half done', 'w1', 'claude-sonnet-5-5', 'Context 142k (35%) · peak 180k', 'Cost $1.23', 'done: it works']) assert.ok(textOf(a).includes(t), t);
  assert.deepStrictEqual(byClass(a, 'mboard-chip-domain').map(textOf), ['api']);
  assert.ok(byClass(a, 'mboard-tone-busy').length >= 1, 'the state badge has a tone');
  const b = byClass(body, 'mboard-card-row')[1];
  assert.ok(textOf(b).includes('No session on this row.'));
  // decision card
  const d = byClass(body, 'mboard-card-decision')[0];
  for (const t of ['d-1', 'from orchestrator', 'Use sqlite']) assert.ok(textOf(d).includes(t), t);
  // domain cards: area, files, entries, check me, who works there
  const api = byClass(body, 'mboard-card-domain')[0];
  for (const t of ['api', 'the server side', 'src/a.js', 'e-1', 'e-2', 'fine entry', 'from w1', 'Working here', 'w1']) assert.ok(textOf(api).includes(t), t);
  assert.deepStrictEqual(byClass(api, 'mboard-checkme').map(textOf), ['check me'], 'one entry carries the mark');
  assert.strictEqual(byClass(api, 'mboard-entry-check').length, 1);
  assert.match(textOf(byClass(body, 'mboard-card-domain')[1]), /No entries\.[\s\S]*No session in this domain\./);
  // sessions: w2 has no row, so it is in the strip with its place; w1 is on its row's card only
  const loose = byClass(body, 'mboard-card-session');
  assert.strictEqual(loose.length, 1);
  assert.ok(textOf(loose[0]).includes('w2') && textOf(loose[0]).includes('no domain') && textOf(loose[0]).includes('no row') && textOf(loose[0]).includes('$0.050') && textOf(loose[0]).includes('No report yet.'));
  assert.match(textOf(byClass(body, 'mboard-group-hint').find((x) => /in all/.test(textOf(x)))), /2 in all/);
});

test('no session is lost: one on a closed row or with no row is in the strip, each session once', () => {
  const run = fullRun();
  run.workers.push({ id: 'w3', name: 'w3', domain: 'ui', row: 'gone', cost: 0, lastReport: null });
  const ctx = setup();
  const body = opened(ctx, run);
  const ids = byClass(body, 'mboard-card-session').map((c) => textOf(byClass(c, 'mboard-key')[0]));
  assert.deepStrictEqual(ids, ['w2', 'w3']);
  const onRows = byClass(body, 'mboard-card-row').flatMap((c) => byClass(c, 'mboard-sess').map((x) => textOf(byClass(x, 'mboard-key')[0])));
  assert.deepStrictEqual(onRows, ['w1']);
});

test('buttons: Edit/Close per row, Edit/Remove per decision, Remove per entry, Seen per to-look-at', () => {
  const ctx = setup();
  const body = opened(ctx);
  assert.strictEqual(buttons(body, 'Edit').length, 3);
  assert.strictEqual(buttons(body, 'Close').length, 2);
  assert.strictEqual(buttons(body, 'Remove').length, 3, 'one decision + two entries');
  assert.strictEqual(buttons(body, 'Seen').length, 1);
});

test('sections: another feature adds a section to the orchestrator card and to every domain card', () => {
  const ctx = setup();
  ctx.view.sections.orchestrator.push(({ run }) => { const d = ctx.doc.createElement('div'); d.className = 'mboard-csec t2-orch'; d.textContent = `tools of ${run.runId}`; return d; });
  ctx.view.sections.domain.push(({ domain }) => { const d = ctx.doc.createElement('div'); d.className = 't2-dom'; d.textContent = `tools in ${domain.name}`; return d; });
  ctx.view.sections.domain.push(() => null);
  const body = opened(ctx);
  assert.strictEqual(byClass(byClass(body, 'mboard-card-orch')[0], 't2-orch').length, 1);
  assert.deepStrictEqual(byClass(body, 't2-dom').map(textOf), ['tools in api', 'tools in ui']);
});

test('empty: no board, no domains, no workers each render without an error', () => {
  const ctx = setup();
  const body = opened(ctx, { runId: 'r1', method: 'new', todoText: '(no board: this run\'s root has no launch directory)', board: null, domains: [], workers: [] });
  assert.match(textOf(body), /no launch directory/);
  assert.match(textOf(body), /No domains\./);
  assert.match(textOf(body), /No sessions yet\./);
  ctx.view.render({ runId: 'r1', method: 'new', board: { rows: [], decisions: [], items: [], look: [], note: '' }, domains: [], workers: [] }, ctx.panelEl);
  const t = textOf(body);
  for (const s of ['No note.', 'No open rows.', 'No decisions.', 'No owner items.', 'Nothing to look at.', 'No domains.', 'No sessions yet.']) assert.ok(t.includes(s), s);
  assert.match(textOf(byClass(ctx.panelEl, 'mboard-toggle')[0]), /Board · 0 open rows · 0 decisions · 0 domains/);
  ctx.view.render({ runId: 'r1', method: 'new' }, ctx.panelEl);   // an answer with none of the fields
  assert.strictEqual(byClass(ctx.panelEl, 'mboard').length, 1, 'one bar, however often it is drawn');
  assert.strictEqual(overlays(ctx.doc).length, 1, 'one modal');
});

test('the badge tone follows the words of a row state', () => {
  const { view } = setup();
  assert.strictEqual(view._stateTone('blocked: waits'), 'bad');
  assert.strictEqual(view._stateTone('done, waiting for landing'), 'ok');
  assert.strictEqual(view._stateTone('doing: css'), 'busy');
  assert.strictEqual(view._stateTone('open'), 'info');
  assert.strictEqual(view._stateTone(''), 'info');
});

test('untrusted text: markup in a row, an entry, a decision, a report, a note stays text; no img element exists', () => {
  const ctx = setup();
  const run = fullRun();
  run.board.decisions[0].text = EVIL;
  run.board.note = EVIL;
  run.board.look[0].what = EVIL;
  run.workers[0].lastReport.summary = EVIL;
  run.domains[0].area = EVIL;
  const body = opened(ctx, run);
  assert.ok(textOf(body).includes(EVIL), 'shown as written');
  assert.strictEqual(walk(ctx.doc.body).filter((c) => c.tagName === 'IMG').length, 0);
  assert.ok(walk(ctx.doc.body).every((c) => !c.innerHTML), 'no innerHTML was set anywhere');
  assert.ok(walk(ctx.doc.body).every((c) => !Object.keys(c.style).length), 'no inline style');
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
    const root = opened(ctx);
    const list = buttons(root, label);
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
  const body = opened(ctx);
  buttons(body, 'Edit')[0].click();
  const inputs = walk(body).filter((c) => c.classList.contains('mboard-input'));
  assert.deepStrictEqual(inputs.map((i) => i.value), [`Build the thing ${EVIL}`, 'api', 'src/a.js, src/b.js', 'npm test', 'doing', `Do it ${EVIL}`]);
  buttons(body, 'Save')[0].click();
  await flush();
  assert.strictEqual(ctx.calls.length, 0, 'unchanged: no request');
  assert.strictEqual(buttons(body, 'Save').length, 0, 'the editor closed');

  buttons(body, 'Edit')[0].click();
  const ins = walk(body).filter((c) => c.classList.contains('mboard-input'));
  ins[0].value = 'New title'; ins[2].value = 'src/a.js, src/c.js'; ins[4].value = 'blocked';
  await afterClick(ctx, buttons(body, 'Save')[0]);
  assert.deepStrictEqual(JSON.parse(ctx.calls[0].opts.body), { runId: 'r1', action: 'row', key: 'r-a', title: 'New title', touches: ['src/a.js', 'src/c.js'], state: 'blocked' });
});

test('actions: close a row with and without a look text; edit a decision', async () => {
  let ctx = setup({ answers: okAnswers() });
  let body = opened(ctx);
  buttons(body, 'Close')[0].click();
  walk(body).find((c) => c.classList.contains('mboard-input')).value = ' check the colours ';
  await afterClick(ctx, buttons(body, 'Close row')[0]);
  assert.deepStrictEqual(JSON.parse(ctx.calls[0].opts.body), { runId: 'r1', action: 'close_row', key: 'r-a', look: 'check the colours' });

  ctx = setup({ answers: okAnswers() });
  body = opened(ctx);
  buttons(body, 'Close')[1].click();
  await afterClick(ctx, buttons(body, 'Close row')[0]);
  assert.deepStrictEqual(JSON.parse(ctx.calls[0].opts.body), { runId: 'r1', action: 'close_row', key: 'r-b' }, 'no look text: no look field');

  ctx = setup({ answers: okAnswers() });
  body = opened(ctx);
  buttons(body, 'Edit')[2].click();
  walk(body).find((c) => c.classList.contains('mboard-input') && c.value === 'Use sqlite').value = 'Use postgres';
  await afterClick(ctx, buttons(body, 'Save')[0]);
  assert.deepStrictEqual(JSON.parse(ctx.calls[0].opts.body), { runId: 'r1', action: 'decision', key: 'd-1', text: 'Use postgres' });
});

test('a removal asks first; a "no" sends nothing', async () => {
  const ctx = setup({ answers: okAnswers() });
  ctx.window.confirm = () => false;
  const body = opened(ctx);
  buttons(body, 'Remove')[0].click();
  await flush();
  assert.strictEqual(ctx.calls.length, 0);
});

test('a refused action shows the server\'s error text and keeps the editor; 401 and network failure too', async () => {
  const ctx = setup({ answers: [{ body: { error: 'title: too long (300 max)', op: 'row.put' } }, { body: fullRun() }, { status: 401, body: { error: 'unauthorized' } }, { body: fullRun() }, { throwJson: true, status: 502 }, { body: fullRun() }] });
  const body = opened(ctx);
  const msg = byClass(body, 'mboard-msg')[0];
  assert.ok(msg.classList.contains('hidden'));
  buttons(body, 'Edit')[0].click();
  walk(body).find((c) => c.classList.contains('mboard-input')).value = 'x';
  await afterClick(ctx, buttons(body, 'Save')[0]);
  assert.strictEqual(msg.textContent, 'title: too long (300 max)');
  assert.ok(!msg.classList.contains('hidden'));
  assert.strictEqual(buttons(body, 'Save').length, 1, 'the editor stays open with what was typed');
  await afterClick(ctx, buttons(body, 'Save')[0]);
  assert.strictEqual(msg.textContent, 'unauthorized');
  await afterClick(ctx, buttons(body, 'Save')[0]);
  assert.match(msg.textContent, /502/);
  buttons(body, 'Cancel')[0].click();
  // a failing fetch: an error, no throw
  const ctx2 = setup({ answers: () => { throw new Error('offline'); } });
  const body2 = opened(ctx2);
  await afterClick(ctx2, buttons(body2, 'Seen')[0]);
  assert.match(byClass(body2, 'mboard-msg')[0].textContent, /offline/);
});

test('after an action the board shows the server\'s new state; a run that arrives while editing waits for the editor', async () => {
  const after = fullRun();
  after.board.look = [];
  const ctx = setup({ answers: [{ body: { ok: true } }, { body: after }] });
  const body = opened(ctx);
  await afterClick(ctx, buttons(body, 'Seen')[0]);
  assert.strictEqual(buttons(body, 'Seen').length, 0);
  assert.match(textOf(body), /Nothing to look at\./);

  buttons(body, 'Edit')[0].click();
  const next = fullRun(); next.board.rows = [];
  ctx.view.render(next, ctx.panelEl);
  assert.strictEqual(buttons(body, 'Save').length, 1, 'the open editor is not wiped');
  buttons(body, 'Cancel')[0].click();
  assert.match(textOf(body), /No open rows\./, 'the newest run shows once the editor closes');
});

test('the to-look-at list has no control that holds anything: only "Seen"', () => {
  const ctx = setup();
  const body = opened(ctx);
  const sec = byClass(body, 'mboard-csec').find((s) => /^To look at/.test(textOf(byClass(s, 'mboard-clbl')[0])));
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

// ---- the tools of the orchestrator and of the domains ---------------------------

const LONG_RUN = `node tools/${'x'.repeat(400)}.js --all`;
function toolsRun() {
  const run = fullRun();
  run.board.tools = [
    { key: 'o-tool', what: 'lists the board', run: 'node o.js', kind: 'script', where: '', at: '2026-11-29T10:00:00Z', checkMe: false },
  ];
  run.domains[0].tools = [
    { key: 't-build', what: `builds ${EVIL}`, run: LONG_RUN, kind: 'script', where: '', at: '2026-11-30T08:15:00Z', checkMe: false },
    { key: 't-app', what: 'asks the app', run: 'app_tool {}', kind: 'app', where: 'mail_send', at: '', checkMe: true },
  ];
  run.workers[1].domain = 'api';   // the loose session w2 works in the domain with tools
  return run;
}

test('tools: the orchestrator card and a domain card draw keys, what, run line, kind, check me and the written date', () => {
  const ctx = setup();
  const body = opened(ctx, toolsRun());
  const orch = byClass(body, 'mboard-card-orch')[0];
  assert.deepStrictEqual(byClass(orch, 'mboard-clbl').map(textOf), ['Orchestrator note', 'Owner items · 1', 'To look at · 1', 'Tools · 1']);
  const ot = byClass(orch, 'mboard-tool');
  assert.strictEqual(ot.length, 1);
  for (const t of ['o-tool', 'script', 'lists the board', 'node o.js', 'written 2026-11-29']) assert.ok(textOf(ot[0]).includes(t), t);
  const api = byClass(body, 'mboard-card-domain')[0];
  const labels = byClass(api, 'mboard-clbl').map(textOf);
  assert.ok(labels.indexOf('Tools · 2') < labels.indexOf('Entries · 2'));
  const tools = byClass(api, 'mboard-tool');
  assert.deepStrictEqual(tools.map((t) => textOf(byClass(t, 'mboard-key')[0])), ['t-build', 't-app']);
  for (const t of ['script', 'written 2026-11-30', `builds ${EVIL}`]) assert.ok(textOf(tools[0]).includes(t), t);
  assert.ok(!textOf(tools[0]).includes('check me'));
  assert.ok(!tools[0].classList.contains('mboard-entry-check'));
  for (const t of ['app tool mail_send', 'asks the app', 'app_tool {}']) assert.ok(textOf(tools[1]).includes(t), t);
  assert.ok(!textOf(tools[1]).includes('written'), 'no date, no chip');
  assert.ok(tools[1].classList.contains('mboard-entry-check'));
  assert.deepStrictEqual(byClass(tools[1], 'mboard-checkme').map(textOf), ['check me']);
  // the run line is clipped for display, the whole line is its title
  const runLine = byClass(tools[0], 'mboard-run')[0];
  assert.strictEqual(runLine.title, LONG_RUN);
  assert.ok(textOf(runLine).length <= 300 && textOf(runLine).endsWith('…'));
  // the domain card head counts them
  assert.ok(byClass(byClass(api, 'mboard-chead')[0], 'mboard-chip').map(textOf).includes('2 tools'));
  assert.ok(!byClass(byClass(byClass(body, 'mboard-card-domain')[1], 'mboard-chead')[0], 'mboard-chip').map(textOf).some((x) => /tool/.test(x)));
});

test('tools: a domain without tools shows "No tools."', () => {
  const ctx = setup();
  const body = opened(ctx, toolsRun());
  const ui = byClass(body, 'mboard-card-domain')[1];
  assert.strictEqual(byClass(ui, 'mboard-tool').length, 0);
  assert.ok(byClass(ui, 'mboard-clbl').map(textOf).includes('Tools · 0'));
  assert.ok(textOf(ui).includes('No tools.'));
  const body2 = opened(setup(), fullRun());   // no tools field anywhere
  assert.ok(textOf(byClass(body2, 'mboard-card-orch')[0]).includes('No tools.'));
});

test('tools: the card of a row whose owner has tools lists them as chips; others show nothing', () => {
  const ctx = setup();
  const body = opened(ctx, toolsRun());
  const a = byClass(body, 'mboard-card-row')[0];
  const sec = byClass(a, 'mboard-csec').find((c) => /^Tools of api/.test(textOf(c)));
  assert.ok(sec, 'the section');
  assert.strictEqual(textOf(byClass(sec, 'mboard-clbl')[0]), 'Tools of api · 2');
  assert.ok(sec.classList.contains('mboard-chips'));
  const chips = byClass(sec, 'mboard-chip-mono');
  assert.deepStrictEqual(chips.map(textOf), ['t-build', 't-app']);
  assert.strictEqual(chips[0].title, `builds ${EVIL}\n${LONG_RUN}`);
  assert.ok(!chips[0].classList.contains('mboard-checkme'));
  assert.ok(chips[1].classList.contains('mboard-checkme'), 'a check me tool is marked');
  const clbls = byClass(a, 'mboard-clbl').map(textOf);
  assert.ok(clbls.indexOf('Domains') + 1 === clbls.indexOf('Tools of api · 2'), 'right after Domains');
  assert.ok(!textOf(byClass(body, 'mboard-card-row')[1]).includes('Tools of'), 'the row of a domain without tools');
});

test('tools: a loose session card shows how many tools its domain has', () => {
  const ctx = setup();
  const body = opened(ctx, toolsRun());
  const loose = byClass(body, 'mboard-card-session');
  assert.strictEqual(loose.length, 1);
  const chips = byClass(loose[0], 'mboard-chip').map(textOf);
  assert.deepStrictEqual(chips.slice(0, 3), ['domain api', '2 tools', 'no row']);
  assert.strictEqual(byClass(loose[0], 'mboard-chip').find((c) => textOf(c) === '2 tools').title, 't-build, t-app');
  const body2 = opened(setup(), fullRun());
  assert.ok(!textOf(byClass(body2, 'mboard-card-session')[0]).includes('tool'), 'a session with no domain: no chip');
});

test('tools: Remove asks first and posts the domain tool with its domain, the orchestrator tool without one', async () => {
  let ctx = setup({ answers: okAnswers() });
  let body = opened(ctx, toolsRun());
  const dom = byClass(byClass(body, 'mboard-card-domain')[0], 'mboard-tool')[0];
  await afterClick(ctx, buttons(dom, 'Remove')[0]);
  assert.deepStrictEqual(ctx.confirms, ['Remove the tool "t-build" from api?']);
  assert.deepStrictEqual(JSON.parse(ctx.calls[0].opts.body), { runId: 'r1', action: 'remove_tool', domain: 'api', key: 't-build' });
  assert.strictEqual(ctx.calls[1].url, '/api/orchestration/run?runId=r1');

  ctx = setup({ answers: okAnswers() });
  body = opened(ctx, toolsRun());
  const orchTool = byClass(byClass(body, 'mboard-card-orch')[0], 'mboard-tool')[0];
  await afterClick(ctx, buttons(orchTool, 'Remove')[0]);
  assert.deepStrictEqual(ctx.confirms, ['Remove the tool "o-tool" from the orchestrator\'s tools?']);
  const sent = JSON.parse(ctx.calls[0].opts.body);
  assert.deepStrictEqual(sent, { runId: 'r1', action: 'remove_tool', key: 'o-tool' });
  assert.ok(!('domain' in sent));
  assert.deepStrictEqual(JSON.parse(JSON.stringify(ctx.view._bodies.removeTool('r1', 'api', 'k'))), { runId: 'r1', action: 'remove_tool', key: 'k', domain: 'api' });
  assert.deepStrictEqual(JSON.parse(JSON.stringify(ctx.view._bodies.removeTool('r1', null, 'k'))), { runId: 'r1', action: 'remove_tool', key: 'k' });

  ctx = setup({ answers: okAnswers() });
  ctx.window.confirm = () => false;
  body = opened(ctx, toolsRun());
  await afterClick(ctx, buttons(byClass(body, 'mboard-card-domain')[0], 'Remove').find((b) => b.classList.contains('mboard-small') && textOf(b.parentNode).startsWith('t-build')));
  assert.strictEqual(ctx.calls.length, 0, 'a "no" posts nothing');
});

test('a row\'s note shows on its card', () => {
  const ctx = setup();
  const body = opened(ctx);
  const a = byClass(body, 'mboard-card-row')[0];
  const sec = byClass(a, 'mboard-csec').find((c) => textOf(byClass(c, 'mboard-clbl')[0] || { textContent: '' }) === 'Note');
  assert.ok(sec && textOf(sec).includes('half done'));
  assert.ok(!byClass(byClass(body, 'mboard-card-row')[1], 'mboard-clbl').map(textOf).includes('Note'), 'no note, no section');
});

test('tools: text of a tool stays text (textContent only)', () => {
  const run = toolsRun();
  run.board.tools[0].what = EVIL;
  run.board.tools[0].run = EVIL;
  run.board.tools[0].key = EVIL;
  run.domains[0].tools[1].where = EVIL;
  const ctx = setup();
  const body = opened(ctx, run);
  const orch = textOf(byClass(body, 'mboard-card-orch')[0]);
  assert.ok(orch.includes(EVIL));
  assert.ok(textOf(byClass(body, 'mboard-card-domain')[0]).includes(`app tool ${EVIL}`));
  assert.strictEqual(walk(ctx.doc.body).filter((c) => c.tagName === 'IMG').length, 0);
  assert.ok(walk(ctx.doc.body).every((c) => !c.innerHTML), 'no innerHTML was set anywhere');
  assert.ok(walk(ctx.doc.body).every((c) => !Object.keys(c.style).length), 'no inline style');
});

// ---- notes of a domain --------------------------------------------------------

const LONG_NOTE = 'x'.repeat(500);
function notesRun() {
  const run = fullRun();
  run.domains[0].notes = [
    { key: 'n-ui', text: `needs the field ${EVIL}`, from: 'ui, row u1', fromDomain: 'ui', fromRow: 'u1', at: '2026-11-30T10:00:00.000Z' },
    { key: 'n-orch', text: LONG_NOTE, from: 'the orchestrator', fromDomain: null, fromRow: null, at: '2026-12-01T08:00:00.000Z' },
  ];
  return run;
}

test('notes: the section of a domain shows key, from, day and text of each note, textContent only', () => {
  const ctx = setup();
  const body = opened(ctx, notesRun());
  const api = byClass(body, 'mboard-card-domain')[0];
  assert.ok(byClass(api, 'mboard-clbl').map(textOf).includes('Notes · 2'));
  const notes = byClass(api, 'mboard-note');
  assert.strictEqual(notes.length, 2);
  assert.strictEqual(textOf(byClass(notes[0], 'mboard-key')[0]), 'n-ui');
  const chips = byClass(notes[0], 'mboard-chip').map(textOf);
  assert.deepStrictEqual(chips, ['from ui, row u1', '2026-11-30']);
  assert.strictEqual(textOf(byClass(notes[0], 'mboard-text')[0]), `needs the field ${EVIL}`);
  assert.deepStrictEqual(byClass(notes[1], 'mboard-chip').map(textOf), ['from the orchestrator', '2026-12-01']);
  assert.strictEqual(textOf(byClass(notes[1], 'mboard-text')[0]), LONG_NOTE);
  assert.ok(textOf(api).includes("Left by other sessions; the domain's worker settles each before it closes its row."));
  assert.ok(!textOf(api).includes('No notes from other domains.'));
  const labels = byClass(api, 'mboard-clbl').map(textOf);
  assert.ok(labels.indexOf('Tools · 0') + 1 === labels.indexOf('Notes · 2') && labels.indexOf('Notes · 2') + 1 === labels.indexOf('Entries · 2'), 'between tools and entries');
  assert.strictEqual(walk(ctx.doc.body).filter((c) => c.tagName === 'IMG').length, 0);
  assert.ok(walk(ctx.doc.body).every((c) => !c.innerHTML), 'no innerHTML was set anywhere');
  assert.ok(walk(ctx.doc.body).every((c) => !Object.keys(c.style).length), 'no inline style');
});

test('notes: the count chip in the head only with notes, singular for one', () => {
  const run = notesRun();
  run.domains[1].notes = [{ key: 'only', text: 't', from: 'api', at: '2026-12-01T00:00:00Z' }];
  const body = opened(setup(), run);
  const [api, ui] = byClass(body, 'mboard-card-domain');
  assert.deepStrictEqual(byClass(api, 'mboard-chip-notes').map(textOf), ['2 notes']);
  assert.deepStrictEqual(byClass(ui, 'mboard-chip-notes').map(textOf), ['1 note']);
  const body2 = opened(setup(), fullRun());
  assert.strictEqual(byClass(body2, 'mboard-chip-notes').length, 0);
});

test('notes: a domain without notes (an old run, no field) draws "Notes · 0" and the empty text', () => {
  const ctx = setup();
  const body = opened(ctx, fullRun());
  for (const card of byClass(body, 'mboard-card-domain')) {
    assert.ok(byClass(card, 'mboard-clbl').map(textOf).includes('Notes · 0'));
    assert.ok(textOf(card).includes('No notes from other domains.'));
    assert.strictEqual(byClass(card, 'mboard-note').length, 0);
    assert.ok(!textOf(card).includes('Left by other sessions'), 'no hint without notes');
  }
});

test('notes: Remove asks first; "no" posts nothing, "yes" posts remove_domain_note', async () => {
  let ctx = setup({ answers: okAnswers() });
  ctx.window.confirm = (m) => { ctx.confirms.push(m); return false; };
  let body = opened(ctx, notesRun());
  await afterClick(ctx, buttons(byClass(body, 'mboard-note')[0], 'Remove')[0]);
  assert.deepStrictEqual(ctx.confirms, ['Remove the note "n-ui" for api? Settle it first: an entry, a fix, or a row.']);
  assert.strictEqual(ctx.calls.length, 0, 'a "no" posts nothing');

  ctx = setup({ answers: okAnswers() });
  body = opened(ctx, notesRun());
  await afterClick(ctx, buttons(byClass(body, 'mboard-note')[1], 'Remove')[0]);
  assert.deepStrictEqual(ctx.confirms, ['Remove the note "n-orch" for api? Settle it first: an entry, a fix, or a row.']);
  assert.deepStrictEqual(JSON.parse(ctx.calls[0].opts.body), { runId: 'r1', action: 'remove_domain_note', domain: 'api', key: 'n-orch' });
  assert.strictEqual(ctx.calls[1].url, '/api/orchestration/run?runId=r1');
  assert.deepStrictEqual(JSON.parse(JSON.stringify(ctx.view._bodies.removeDomainNote('r1', 'api', 'k'))), { runId: 'r1', action: 'remove_domain_note', domain: 'api', key: 'k' });
});
