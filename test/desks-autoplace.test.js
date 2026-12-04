// Desks autoPlace (src/desks.js, src/ws/desks-handler.js): a group of tabs goes
// onto the desk called `name` (found or created), tiled, and the group is
// recorded server-side so it happens once. The generic part only; which tabs
// belong together is the caller's (platform/test/app-desk-pairing.test.js).
//
//   node --test test/

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createDesksStore } = require('../src/desks');
const desksHandler = require('../src/ws/desks-handler');
const layout = require('../public/desk-layout');

const quiet = { error() {}, warn() {} };
const tmpFile = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'desks-ap-')), 'data', 'desks.json');
const group = [{ kind: 'apps', key: 'shop', title: 'shop' }, { kind: 'cli', key: 'app-shop', title: 'shop (cli)' }];

test('autoPlace creates the desk by name, moves every tab, tiles and records the group', () => {
  const s = createDesksStore({ file: tmpFile(), log: quiet });
  const r = s.autoPlace({ name: 'shop', tabs: group });
  assert.ok(r.ok && r.placed && r.created);
  const st = s.get();
  assert.strictEqual(st.desks.length, 1);
  assert.strictEqual(st.desks[0].name, 'shop');
  assert.deepStrictEqual(st.desks[0].windows.map(w => w.key), ['shop', 'app-shop']);
  const tiles = layout.tile(2);
  st.desks[0].windows.forEach((w, i) => assert.deepStrictEqual(w.geom, tiles[i], 'same layout as Tile all'));
  assert.strictEqual(st.placed.length, 1);
});

test('autoPlace reuses an existing desk of that name and tiles all of its windows', () => {
  const s = createDesksStore({ file: tmpFile(), log: quiet });
  s.createDesk({ id: 'mine', name: 'shop' });
  s.moveTab({ deskId: 'mine', kind: 'cli', key: 'other' });
  const r = s.autoPlace({ name: 'shop', tabs: group });
  assert.ok(r.ok && r.placed);
  assert.strictEqual(r.created, false);
  assert.strictEqual(r.deskId, 'mine');
  const st = s.get();
  assert.strictEqual(st.desks.length, 1);
  assert.strictEqual(st.desks[0].windows.length, 3);
  const tiles = layout.tile(3);
  st.desks[0].windows.slice().sort((a, b) => a.z - b.z).forEach((w, i) => assert.deepStrictEqual(w.geom, tiles[i]));
});

test('a recorded group is never placed again: returned or moved tabs stay where the owner put them', () => {
  const s = createDesksStore({ file: tmpFile(), log: quiet });
  const first = s.autoPlace({ name: 'shop', tabs: group });
  s.returnTab({ kind: 'cli', key: 'app-shop' });
  s.createDesk({ id: 'other', name: 'Other' });
  s.moveTab({ deskId: 'other', kind: 'apps', key: 'shop' });
  const again = s.autoPlace({ name: 'shop', tabs: group });
  assert.ok(again.ok);
  assert.strictEqual(again.placed, false);
  assert.strictEqual(again.deskId, null, 'the desk is gone, and stays gone');
  const st = s.get();
  assert.strictEqual(st.desks.find(d => d.name === 'shop'), undefined, 'its last window left, so the desk went; nothing pulled back');
  assert.deepStrictEqual(st.desks.find(d => d.id === 'other').windows.map(w => w.key), ['shop']);
  assert.strictEqual(st.placed.length, 1);
});

test('a second change CLI of the same app is a new group: it joins the desk and all are tiled', () => {
  const s = createDesksStore({ file: tmpFile(), log: quiet });
  s.autoPlace({ name: 'shop', tabs: group });
  const r = s.autoPlace({ name: 'shop', tabs: [group[0], { kind: 'cli', key: 'app-shop-2' }] });
  assert.ok(r.placed);
  const d = s.get().desks;
  assert.strictEqual(d.length, 1);
  assert.strictEqual(d[0].windows.length, 3);
});

test('the record survives a restart and follows a rekey', () => {
  const file = tmpFile();
  const a = createDesksStore({ file, log: quiet });
  a.autoPlace({ name: 'shop', tabs: group });
  a.rekey({ kind: 'cli', from: 'app-shop', to: 'shop-session' });
  const b = createDesksStore({ file, log: quiet });
  assert.deepStrictEqual(b.get().placed[0].tabs.map(t => t.key), ['shop', 'shop-session']);
  const r = b.autoPlace({ name: 'shop', tabs: [group[0], { kind: 'cli', key: 'shop-session' }] });
  assert.strictEqual(r.placed, false);
});

test('bad input is refused', () => {
  const s = createDesksStore({ file: tmpFile(), log: quiet });
  assert.strictEqual(s.autoPlace({ name: '  ', tabs: group }).ok, false);
  assert.strictEqual(s.autoPlace({ name: 'x', tabs: [] }).ok, false);
  assert.strictEqual(s.autoPlace({ name: 'x', tabs: [{ kind: 'Bad!', key: 'k' }] }).ok, false);
});

test('two dashboards asking at once make one desk; both get an answer, one says placed', () => {
  const sent = [];
  const broadcaster = { broadcast: (m) => sent.push(['all', m]) };
  const h = desksHandler.create(broadcaster, { file: tmpFile() });
  const mkWs = (name) => ({ send: (j) => sent.push([name, JSON.parse(j)]) });
  const a = mkWs('a'), b = mkWs('b');
  h.handleMessage(a, { type: 'desks:autoPlace', name: 'shop', tabs: group, reqId: 'r1' });
  h.handleMessage(b, { type: 'desks:autoPlace', name: 'shop', tabs: group, reqId: 'r2' });
  const st = h.store.get();
  assert.strictEqual(st.desks.length, 1);
  assert.strictEqual(st.desks[0].windows.length, 2);
  const replies = sent.filter(([w, m]) => m.type === 'desks:autoPlaced');
  assert.deepStrictEqual(replies.map(([w, m]) => [w, m.reqId, m.placed]), [['a', 'r1', true], ['b', 'r2', false]]);
  assert.strictEqual(sent.filter(([w, m]) => m.type === 'desks:state').length, 1, 'one change, one broadcast');
});
