// Pruning session folders by age (src/session-prune.js). Temp directories only,
// set mtimes and an injected clock: nothing here touches real session folders.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createSessionPrune, createIsLive } = require('../src/session-prune');

const DAY = 86400000;
const NOW = Date.parse('2026-06-01T00:00:00Z');

function tmp() { return fs.mkdtempSync(path.join(os.tmpdir(), 'prune-')); }

// A session folder whose newest age file is `days` old.
function folder(root, name, days, { images = ['shot.png', 'uploads/a.JPG', 'uploads/b.webp', 'c.gif', 'd.jpeg'] } = {}) {
  const dir = path.join(root, name);
  fs.mkdirSync(path.join(dir, 'uploads'), { recursive: true });
  const t = new Date(NOW - days * DAY);
  for (const f of ['TODO.md', 'NOTES.md', 'transcript.jsonl']) {
    fs.writeFileSync(path.join(dir, f), f);
    fs.utimesSync(path.join(dir, f), t, t);
  }
  for (const i of images) fs.writeFileSync(path.join(dir, i), 'x'.repeat(100));
  fs.writeFileSync(path.join(dir, 'uploads', 'doc.pdf'), 'pdf');
  return dir;
}

function prefs(imagesDays, folderDays) {
  return { get: (k) => ({ pruneImagesDays: imagesDays, pruneFolderDays: folderDays })[k] };
}

function make(root, o = {}) {
  const called = [];
  const p = createSessionPrune({
    roots: [root], isLive: () => false, beforeDelete: (d) => { called.push([d, fs.existsSync(d)]); },
    prefs: prefs(30, 90), now: () => NOW, ...o,
  });
  return { p, called };
}

test('step 1: images go, the transcript and the other files stay', () => {
  const root = tmp();
  const dir = folder(root, 'old', 40);
  const { p, called } = make(root);
  const r = p.run();
  assert.strictEqual(r.images.folders, 1);
  assert.strictEqual(r.images.files, 5);
  assert.strictEqual(r.images.bytes, 500);
  assert.strictEqual(r.folders.folders, 0);
  assert.ok(fs.existsSync(path.join(dir, 'transcript.jsonl')));
  assert.ok(fs.existsSync(path.join(dir, 'TODO.md')));
  assert.ok(fs.existsSync(path.join(dir, 'uploads', 'doc.pdf')));
  for (const i of ['shot.png', 'uploads/a.JPG', 'uploads/b.webp', 'c.gif', 'd.jpeg']) assert.ok(!fs.existsSync(path.join(dir, i)), i);
  assert.deepStrictEqual(called, []);
  assert.strictEqual(p.run().images.folders, 0);   // a second run finds nothing
});

test('a young folder is untouched', () => {
  const root = tmp();
  const dir = folder(root, 'young', 5);
  make(root).p.run();
  assert.ok(fs.existsSync(path.join(dir, 'shot.png')));
});

test('age is the newest of TODO.md, NOTES.md, transcript.jsonl', () => {
  const root = tmp();
  const dir = folder(root, 'a', 200);
  const t = new Date(NOW - 2 * DAY);
  fs.utimesSync(path.join(dir, 'NOTES.md'), t, t);
  make(root).p.run();
  assert.ok(fs.existsSync(path.join(dir, 'shot.png')));
});

test('step 2: beforeDelete is called with the folder, then the folder goes', () => {
  const root = tmp();
  const dir = folder(root, 'ancient', 120);
  const real = fs.realpathSync(dir);
  const { p, called } = make(root);
  const r = p.run();
  assert.deepStrictEqual(called, [[real, true]]);   // still there when called
  assert.ok(!fs.existsSync(dir));
  assert.strictEqual(r.folders.folders, 1);
  assert.strictEqual(r.images.folders, 0);
});

test('a throwing beforeDelete keeps the folder', () => {
  const root = tmp();
  const dir = folder(root, 'ancient', 120);
  const { p } = make(root, { beforeDelete: () => { throw new Error('no totals'); } });
  const r = p.run();
  assert.ok(fs.existsSync(dir));
  assert.strictEqual(r.errors.length, 1);
});

test('a live folder is never touched, at either step', () => {
  const root = tmp();
  const a = folder(root, 'live-old', 40);
  const b = folder(root, 'live-ancient', 400);
  const c = folder(root, 'dead', 400);
  const { p, called } = make(root, { isLive: (d) => /live-/.test(d) });
  p.run();
  assert.ok(fs.existsSync(path.join(a, 'shot.png')));
  assert.ok(fs.existsSync(path.join(b, 'shot.png')));
  assert.ok(!fs.existsSync(c));
  assert.strictEqual(called.length, 1);
});

test('a throwing isLive counts as live', () => {
  const root = tmp();
  const a = folder(root, 'x', 400);
  make(root, { isLive: () => { throw new Error('?'); } }).p.run();
  assert.ok(fs.existsSync(a));
});

test('both settings 0 (or unset): nothing is deleted', () => {
  const root = tmp();
  const a = folder(root, 'x', 4000);
  for (const pr of [prefs(0, 0), { get: () => undefined }]) {
    const { p, called } = make(root, { prefs: pr });
    const r = p.run();
    assert.strictEqual(r.images.folders + r.folders.folders, 0);
    assert.strictEqual(p.preview().folders.folders, 0);
    assert.deepStrictEqual(called, []);
  }
  assert.ok(fs.existsSync(path.join(a, 'shot.png')));
});

test('only images set: the folder is never deleted; only folder set: images go with it', () => {
  const root = tmp();
  const a = folder(root, 'x', 4000);
  make(root, { prefs: prefs(30, 0) }).p.run();
  assert.ok(fs.existsSync(path.join(a, 'transcript.jsonl')));
  assert.ok(!fs.existsSync(path.join(a, 'shot.png')));
  const b = folder(root, 'y', 100);
  make(root, { prefs: prefs(0, 90) }).p.run();
  assert.ok(!fs.existsSync(b));
});

test('a path outside the roots is never deleted: symlinks are skipped, a missing root is ignored', () => {
  const root = tmp();
  const outside = tmp();
  const target = folder(outside, 'target', 400);
  fs.symlinkSync(target, path.join(root, 'link'));
  const inner = folder(root, 'inner', 400);
  fs.symlinkSync(outside, path.join(inner, 'uploads2'));
  fs.symlinkSync(path.join(target, 'shot.png'), path.join(inner, 'sneaky.png'));
  const { p } = make(root, { roots: [root, path.join(root, 'missing'), path.join(root, 'link')] });
  const pv = p.preview();
  assert.deepStrictEqual(pv.folders.items.map(i => path.basename(i.dir)).sort(), ['inner']);
  p.run();
  assert.ok(fs.existsSync(path.join(target, 'shot.png')));
  assert.ok(fs.existsSync(path.join(target, 'TODO.md')));
  assert.ok(!fs.existsSync(inner));
});

test('a symlink to a file under a step-1 folder is not followed', () => {
  const root = tmp();
  const outside = tmp();
  fs.writeFileSync(path.join(outside, 'precious.png'), 'x');
  const dir = folder(root, 'f', 40);
  fs.symlinkSync(path.join(outside, 'precious.png'), path.join(dir, 'link.png'));
  make(root).p.run();
  assert.ok(fs.existsSync(path.join(outside, 'precious.png')));
});

test('a directory without an age file is left alone', () => {
  const root = tmp();
  const dir = path.join(root, 'other');
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'a.png'), 'x');
  make(root).p.run();
  assert.ok(fs.existsSync(path.join(dir, 'a.png')));
});

test('roots may be a function, and a folder under two roots is counted once', () => {
  const root = tmp();
  folder(root, 'x', 120);
  const { p } = make(root, { roots: () => [root, root] });
  assert.strictEqual(p.preview().folders.folders, 1);
});

test('preview lists what run then removes, and deletes nothing itself', () => {
  const root = tmp();
  const a = folder(root, 'img-only', 40);
  const b = folder(root, 'gone', 120);
  folder(root, 'young', 1);
  const { p, called } = make(root);
  const before = fs.readdirSync(root).sort();
  const pv = p.preview();
  assert.deepStrictEqual(called, []);
  assert.deepStrictEqual(fs.readdirSync(root).sort(), before);
  assert.ok(fs.existsSync(path.join(a, 'shot.png')));
  assert.ok(fs.existsSync(b));
  assert.strictEqual(pv.images.folders, 1);
  assert.strictEqual(pv.images.files, 5);
  assert.strictEqual(pv.folders.folders, 1);
  const folderBytes = pv.folders.bytes;
  assert.ok(folderBytes > 0);
  const r = p.run();
  assert.deepStrictEqual(r.images.items.map(i => [i.dir, i.files, i.bytes]), pv.images.items.map(i => [i.dir, i.files, i.bytes]));
  assert.deepStrictEqual(r.folders.items.map(i => [i.dir, i.bytes]), pv.folders.items.map(i => [i.dir, i.bytes]));
  assert.strictEqual(r.images.bytes, pv.images.bytes);
  assert.strictEqual(r.folders.bytes, folderBytes);
});

// ── createIsLive: what the server protects ─────────────────────────────────────

test('createIsLive: tabs, saved sessions, the manifest, open runs and run directories are protected', () => {
  const home = tmp();
  const root = path.join(home, 'data', 'sessions');
  const names = ['tab', 'saved', 'manifest', 'open-orch', 'open-worker', 'closed-orch', 'closed-worker', 'free', 'holds-run'];
  for (const n of names) folder(root, n, 400);
  const d = (n) => path.join(root, n);
  fs.writeFileSync(path.join(home, 'data', 'cli-open-tabs.json'), JSON.stringify([{ settings: { sessionDir: d('manifest') } }]));
  const mgr = {
    sessions: new Map([['t1', { getSettings: () => ({ sessionDir: d('tab') }) }]]),
    listSaved: () => [{ id: 's', settings: { sessionDir: d('saved') } }],
  };
  const runs = {
    open: { runId: 'open', closed: false, runDir: path.join(home, 'runs', 'open'), orchestratorDir: d('open-orch'), workers: [{ sessionDir: d('open-worker') }] },
    shut: { runId: 'shut', closed: true, runDir: path.join(home, 'runs', 'shut'), orchestratorDir: d('closed-orch'), workers: [{ sessionDir: d('closed-worker') }] },
    odd: { runId: 'odd', closed: true, runDir: path.join(d('holds-run'), 'run'), orchestratorDir: d('x'), workers: [] },
  };
  const orchestration = { listRuns: () => Object.values(runs).map(r => ({ runId: r.runId })), getRun: (id) => runs[id] };
  const isLive = createIsLive({ mgr, orchestration, dataHome: home });
  const calls = [];
  const p = createSessionPrune({ roots: [root], isLive, beforeDelete: (x) => calls.push(path.basename(x)), prefs: prefs(30, 90), now: () => NOW });
  assert.deepStrictEqual(p.preview().folders.items.map(i => path.basename(i.dir)).sort(), ['closed-orch', 'closed-worker', 'free']);
  p.run();
  for (const n of names) assert.strictEqual(fs.existsSync(d(n)), !['closed-orch', 'closed-worker', 'free'].includes(n), n);
  assert.deepStrictEqual(calls.sort(), ['closed-orch', 'closed-worker', 'free']);
});

test('createIsLive: a failing refresh plans nothing', () => {
  const home = tmp();
  const root = path.join(home, 'data', 'sessions');
  folder(root, 'a', 400);
  const isLive = createIsLive({ mgr: { sessions: new Map(), listSaved: () => [] }, orchestration: { listRuns: () => { throw new Error('boom'); }, getRun: () => null }, dataHome: home });
  const p = createSessionPrune({ roots: [root], isLive, prefs: prefs(30, 90), now: () => NOW });
  assert.strictEqual(p.preview().folders.folders, 0);
  assert.strictEqual(p.run().folders.folders, 0);
  assert.ok(fs.existsSync(path.join(root, 'a')));
});
