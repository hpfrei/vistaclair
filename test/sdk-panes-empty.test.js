// The session panel's TODO and NOTES panes (public/sdk-panel.js, onTodo / renderTodo / renderNotes) and
// their empty texts: without `empty` in the `sdk:todo` answer they read "No TODO.md yet." / "No NOTES.md yet.";
// with it, the answer's own (untrusted) texts, HTML-escaped; a change of only `empty.notes` re-renders the
// notes pane. Method-neutral: the panel only knows the answer's fields.
//
//   node --test test/sdk-panes-empty.test.js

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const test = require('node:test');
const assert = require('node:assert');

// An element with only what these panes touch: a settable innerHTML.
const el = () => ({ innerHTML: '', querySelectorAll: () => [] });
const dashboard = {
  sendWs() {}, state: {}, escHtml: (t) => String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'), registerModule() {}, _tabHooks: { onChange() {} }, isPhone: () => false,
  renderMarkdown(text, node) { node.innerHTML = `<md>${text}</md>`; }, renderMarkdownDebounced() {}, cancelRenderDebounce() {},
};
const window = { dashboard, sdkActivity: require('../public/sdk-activity.js') };
const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'sdk-panel.js'), 'utf8');
vm.runInContext(src, vm.createContext({ window, document: { createElement: () => ({}), addEventListener() {}, body: {} }, console, setTimeout, clearTimeout }));
const { _Area: Area } = window.sdkPanel;

// A box as far as onTodo looks at it: the real prototype, fake parts (the header is not under test).
function makeArea() {
  const area = Object.create(Area.prototype);
  Object.assign(area, {
    sessId: 'sess-1', label: 's', view: 'notes', todoEl: el(), notesEl: el(), notesPane: el(),
    todo: null, renderHeader() {},
  });
  return area;
}
const TODO_EMPTY = '<div class="sdk-empty">No TODO.md yet.</div>';
const NOTES_EMPTY = '<div class="sdk-empty">No NOTES.md yet.</div>';

test('no rows, no notes, no `empty`: the two default texts, exactly', () => {
  const a = makeArea();
  a.onTodo({ type: 'sdk:todo', sessId: 'sess-1', rows: [], notes: '' });
  assert.strictEqual(a.todoEl.innerHTML, TODO_EMPTY);
  assert.strictEqual(a.notesEl.innerHTML, NOTES_EMPTY);
  const b = makeArea();
  b.onTodo({ type: 'sdk:todo', sessId: 'sess-1' });
  assert.strictEqual(b.todoEl.innerHTML, TODO_EMPTY);
  assert.strictEqual(b.notesEl.innerHTML, NOTES_EMPTY);
});

test('`empty` texts replace the defaults, HTML-escaped', () => {
  const a = makeArea();
  a.onTodo({ type: 'sdk:todo', sessId: 'sess-1', rows: [], notes: '', empty: { todo: 'A <b>', notes: 'B' } });
  assert.strictEqual(a.todoEl.innerHTML, '<div class="sdk-empty">A &lt;b&gt;</div>');
  assert.strictEqual(a.notesEl.innerHTML, '<div class="sdk-empty">B</div>');
});

test('a non-string `empty` entry falls back to its default', () => {
  const a = makeArea();
  a.onTodo({ type: 'sdk:todo', sessId: 'sess-1', rows: [], notes: '', empty: { todo: 5, notes: { x: 1 } } });
  assert.strictEqual(a.todoEl.innerHTML, TODO_EMPTY);
  assert.strictEqual(a.notesEl.innerHTML, NOTES_EMPTY);
});

test('rows and notes win over `empty`', () => {
  const a = makeArea();
  a.onTodo({ type: 'sdk:todo', sessId: 'sess-1', rows: [{ id: 'r1', description: 'd', dependsOn: '', status: 'open' }], notes: '# n', empty: { todo: 'E1', notes: 'E2' } });
  assert.match(a.todoEl.innerHTML, /<table class="sdk-todo">/);
  assert.ok(!a.todoEl.innerHTML.includes('E1'));
  assert.strictEqual(a.notesEl.innerHTML, '<md># n</md>');
});

test('a second answer that changes only empty.notes re-renders the notes pane (and only that text)', () => {
  const a = makeArea();
  a.onTodo({ type: 'sdk:todo', sessId: 'sess-1', rows: [], notes: '', empty: { todo: 'T', notes: 'first' } });
  assert.strictEqual(a.notesEl.innerHTML, '<div class="sdk-empty">first</div>');
  a.onTodo({ type: 'sdk:todo', sessId: 'sess-1', rows: [], notes: '', empty: { todo: 'T', notes: 'second' } });
  assert.strictEqual(a.notesEl.innerHTML, '<div class="sdk-empty">second</div>');
  assert.strictEqual(a.todoEl.innerHTML, '<div class="sdk-empty">T</div>');
  // The same answer again changes nothing; the empty texts going away brings the defaults back.
  a.notesEl.innerHTML = 'untouched';
  a.onTodo({ type: 'sdk:todo', sessId: 'sess-1', rows: [], notes: '', empty: { todo: 'T', notes: 'second' } });
  assert.strictEqual(a.notesEl.innerHTML, 'untouched');
  a.onTodo({ type: 'sdk:todo', sessId: 'sess-1', rows: [], notes: '' });
  assert.strictEqual(a.notesEl.innerHTML, NOTES_EMPTY);
  assert.strictEqual(a.todoEl.innerHTML, TODO_EMPTY);
});
