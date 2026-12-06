// Drift guard for the Horst Map (public/horst/horst-map-data.js,
// docs/horst-surfaces.md "Map"): the Map must show what Horst is today. A new
// agent or governance module, a new tool in Horst's chat pack, a new governance
// kind or a new run-action routine fails here until a box names it — or until
// NOT_ON_MAP says why it is not drawn. Plus the drawing's own consistency:
// every edge has two boxes and its hover copy, no two boxes overlap, every
// named source file exists, and the Architecture view carries no hand-counted
// line numbers.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const MAP = require('../public/horst/horst-map-data');
const APPS = path.join(__dirname, '..', 'src', 'apps');

const covered = (field) => {
  const out = new Map(); // name → [box ids]
  for (const n of MAP.NODES) for (const x of n[field] || []) out.set(x, [...(out.get(x) || []), n.id]);
  return out;
};

test('every agent and governance module is drawn by a box, or excluded with a reason', () => {
  const src = covered('src');
  const missing = [];
  for (const dir of ['agent', 'governance']) {
    for (const f of fs.readdirSync(path.join(APPS, dir)).filter((x) => x.endsWith('.js'))) {
      const rel = `${dir}/${f}`;
      if (!src.has(rel) && !MAP.NOT_ON_MAP[rel]) missing.push(rel);
    }
  }
  assert.deepEqual(missing, [], `add a box (src: [...]) or a NOT_ON_MAP reason for: ${missing.join(', ')}`);
  for (const [rel, why] of Object.entries(MAP.NOT_ON_MAP)) {
    assert.ok(typeof why === 'string' && why.length > 10, `${rel}: a real reason`);
    if (rel.endsWith('.js')) assert.ok(fs.existsSync(path.join(APPS, rel)), `NOT_ON_MAP names a file that is gone: ${rel}`);
  }
  for (const [rel, ids] of src) assert.ok(fs.existsSync(path.join(APPS, rel)), `${ids.join(', ')} name a file that is gone: ${rel}`);
});

test('every tool Horst\'s chat is handed is drawn by exactly one box', () => {
  const names = require('../src/apps/platform-horst').platformToolNames();
  assert.ok(names.length > 20, 'the pack is enumerated');
  const tools = covered('tools');
  const missing = names.filter((t) => !tools.has(t) && !MAP.NOT_ON_MAP[`tool:${t}`]);
  assert.deepEqual(missing, [], `name these tools on a box (tools: [...]): ${missing.join(', ')}`);
  const twice = [...tools].filter(([, ids]) => ids.length > 1).map(([t, ids]) => `${t} (${ids.join(', ')})`);
  assert.deepEqual(twice, [], 'a tool lives on one box');
  const gone = [...tools.keys()].filter((t) => !names.includes(t));
  assert.deepEqual(gone, [], `the Map names tools that no longer exist: ${gone.join(', ')}`);
});

test('every governance kind Horst can stage ends at exactly one box', () => {
  const capabilities = require('../src/apps/capabilities');
  const governance = require('../src/apps/governance/horst-governance');
  const all = [...Object.keys(capabilities.horstKinds()), ...Object.keys(governance.KINDS)];
  const kinds = covered('kinds');
  const missing = all.filter((k) => !kinds.has(k) && !MAP.NOT_ON_MAP[`kind:${k}`]);
  assert.deepEqual(missing, [], `name these kinds on a box (kinds: [...]): ${missing.join(', ')}`);
  const twice = [...kinds].filter(([, ids]) => ids.length > 1).map(([k, ids]) => `${k} (${ids.join(', ')})`);
  assert.deepEqual(twice, []);
  const gone = [...kinds.keys()].filter((k) => !all.includes(k));
  assert.deepEqual(gone, [], `the Map names kinds that no longer exist: ${gone.join(', ')}`);
  for (const [kind, to] of Object.entries(MAP.AFTER_EXECUTE)) {
    assert.ok(all.includes(kind), `AFTER_EXECUTE: unknown kind ${kind}`);
    assert.ok(MAP.EDGES.some((e) => e.from === 'done' && e.to === to), `no Executed → ${to} edge for ${kind}`);
    assert.ok((MAP.NODES.find((n) => n.id === to)?.kinds || []).includes(kind), `${kind} hands over to ${to}, which must name it`);
  }
});

test('every run-action routine has its box under "Run the routine"', () => {
  const { RUN_ACTION_KINDS } = require('../src/apps/platform-horst');
  const routines = new Set(MAP.NODES.filter((n) => n.routine).map((n) => n.routine));
  const missing = [...new Set(Object.values(RUN_ACTION_KINDS))].filter((r) => !routines.has(r));
  assert.deepEqual(missing, [], `add a ROUTINES row for: ${missing.join(', ')}`);
  for (const r of routines) assert.ok(MAP.EDGES.some((e) => e.from === 'pol:run' && e.routine === r), `pol:run → ${r}`);
});

test('the drawing is consistent: ids unique, edges between boxes, hover copy everywhere, nothing overlaps or falls off', () => {
  const ids = MAP.NODES.map((n) => n.id);
  assert.equal(new Set(ids).size, ids.length, 'unique ids');
  const byId = new Map(MAP.NODES.map((n) => [n.id, n]));
  const keys = new Set();
  for (const e of MAP.EDGES) {
    const k = `${e.from}>${e.to}`;
    assert.ok(byId.has(e.from) && byId.has(e.to), `edge ${k}: both boxes exist`);
    assert.ok(!keys.has(k), `edge ${k} drawn once`);
    keys.add(k);
    assert.ok(MAP.EDGE_INFO[k], `edge ${k}: hover copy`);
    if (e.gutter) assert.ok(MAP.GUTTERS.includes(e.gutter.y), `edge ${k}: on a gutter`);
  }
  for (const k of Object.keys(MAP.EDGE_INFO)) assert.ok(keys.has(k), `hover copy for an edge that is not drawn: ${k}`);
  for (const n of MAP.NODES) {
    if (n.kind !== 'ctx') assert.ok(MAP.NODE_INFO[n.id], `box ${n.id}: hover copy`);
    assert.ok(n.x >= 0 && n.y >= 0 && n.x + n.w <= MAP.W && n.y + n.h <= Math.min(...MAP.GUTTERS) - 8, `box ${n.id} sits above the gutters, inside the picture`);
  }
  for (const k of Object.keys(MAP.NODE_INFO)) assert.ok(byId.has(k), `hover copy for a box that is not drawn: ${k}`);
  for (const k of Object.keys(MAP.AI_CALLS)) assert.ok(byId.has(k), `AI_CALLS for a box that is not drawn: ${k}`);
  assert.ok(Math.max(...MAP.GUTTERS) < MAP.H, 'the gutters fit');
  const overlap = (a, b) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
  for (let i = 0; i < MAP.NODES.length; i++) {
    for (let j = i + 1; j < MAP.NODES.length; j++) {
      assert.ok(!overlap(MAP.NODES[i], MAP.NODES[j]), `${MAP.NODES[i].id} and ${MAP.NODES[j].id} overlap`);
    }
  }
});

test('the Architecture view carries no hand-counted line numbers, and its module files exist', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'horst', 'horst-arch.js'), 'utf8');
  assert.ok(!/\d+\s+lines\b/.test(src), 'no "N lines" labels: they go stale with every change');
  for (const m of src.matchAll(/src: '([^']+)'/g)) assert.ok(fs.existsSync(path.join(APPS, m[1])), `Architecture names a file that is gone: ${m[1]}`);
});
