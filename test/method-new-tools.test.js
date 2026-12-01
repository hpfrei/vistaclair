// Tools of a domain on the board of the new session method (records.js tool.put / tool.remove,
// the board tool's `tool` action, render.js Tools tables).
//   node --test test/method-new-tools.test.js
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execSync } = require('child_process');
const { callTool } = require('../src/method-new/tool');
const { openRecords, LIMITS } = require('../src/method-new/records');

function setup(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'vc-board-tools-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const tmp = path.join(base, 'launch');          // the launch dir = the run root
  const other = path.join(base, 'elsewhere');     // a cwd that has nothing to do with the store
  const outside = path.join(base, 'outside');     // not in any root
  const wcwd = path.join(base, 'wcwd');           // a worker's cwd
  const wsess = path.join(base, 'wsess');         // a worker's session dir
  for (const d of [tmp, other, outside, wcwd, wsess]) fs.mkdirSync(d, { recursive: true });
  const api = { launchDirOf: (d) => d, excludeFromGit() {}, addOwnerItems() {} };
  const run = { root: tmp, ownerItems: [] };
  const orch = { role: 'orchestrator', worker: null };
  const wk = (domain, row = 'r1') => ({ role: 'worker', worker: { id: 'w1', cwd: wcwd, sessionDir: wsess, method: { domain, row } } });
  const store = path.join(tmp, '.cli_sessions', 'tools');
  const recFile = path.join(tmp, '.cli_sessions', 'records.json');
  const s = {
    base, tmp, other, outside, wcwd, wsess, api, run, orch, wk, store, recFile,
    call: (args, caller) => callTool(run, caller || orch, 'board', args, api),
    lib: () => openRecords(tmp),
    records: () => JSON.parse(fs.readFileSync(recFile, 'utf8')),
    bytes: () => (fs.existsSync(recFile) ? fs.readFileSync(recFile, 'utf8') : null),
    listing: () => {
      const out = [];
      const walk = (d) => {
        if (!fs.existsSync(d)) return;
        for (const e of fs.readdirSync(d, { withFileTypes: true })) {
          const f = path.join(d, e.name);
          out.push(path.relative(store, f) + (e.isSymbolicLink() ? '@' : e.isDirectory() ? '/' : ''));
          if (e.isDirectory()) walk(f);
        }
      };
      walk(store);
      return out.sort();
    },
    script: (dir, name, body) => { const f = path.join(dir, name); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, body); return f; },
  };
  s.call({ action: 'domain', domain: 'build', area: 'building' });
  s.call({ action: 'domain', domain: 'ui', area: 'the ui' });
  return s;
}

// A refusal answers an error and writes neither record nor file.
function refused(s, fn, re) {
  const before = { bytes: s.bytes(), list: s.listing() };
  const r = fn();
  assert.ok(r.error, `expected a refusal, got ${JSON.stringify(r)}`);
  if (re) assert.match(r.error, re);
  assert.strictEqual(s.bytes(), before.bytes, 'records.json unchanged');
  assert.deepStrictEqual(s.listing(), before.list, 'the tools dir unchanged');
  return r;
}

const toolsOf = (s, d) => (d ? s.records().domains[d].tools : s.records().tools);

test('script: copied from the caller\'s cwd, recorded, and it runs from the store in another cwd', (t) => {
  const s = setup(t);
  s.script(s.tmp, 'bin/hello.sh', '#!/bin/sh\necho hello-from-store\n');
  const r = s.call({ action: 'tool', domain: 'build', key: 'hello.sh', what: 'prints a greeting', kind: 'script', file: 'bin/hello.sh' });
  assert.strictEqual(r.ok, true, JSON.stringify(r));
  assert.strictEqual(r.collection, 'tools');
  assert.deepStrictEqual(r.keys, ['hello.sh']);
  assert.strictEqual(r.replaced, false);
  const where = path.join(s.tmp, '.cli_sessions', 'tools', 'build', 'hello.sh');
  assert.deepStrictEqual(r.tool.where, where);
  const [tool] = toolsOf(s, 'build');
  assert.strictEqual(tool.kind, 'script');
  assert.strictEqual(tool.where, where);
  assert.strictEqual(tool.run, where, 'run defaults to the path');
  assert.ok(tool.at);
  assert.strictEqual(fs.statSync(where).mode & 0o777, 0o755);
  assert.strictEqual(execSync(tool.run, { cwd: s.other }).toString(), 'hello-from-store\n');
  assert.deepStrictEqual(s.listing(), ['build/', 'build/hello.sh']);
});

test('script: replace with a new file, replace without a file keeps it, a run containing the path', (t) => {
  const s = setup(t);
  s.script(s.tmp, 'a.sh', '#!/bin/sh\necho one\n');
  s.call({ action: 'tool', domain: 'build', key: 'a', what: 'one', kind: 'script', file: 'a.sh' });
  const where = toolsOf(s, 'build')[0].where;
  s.script(s.tmp, 'a2.sh', '#!/bin/sh\necho two\n');
  const r = s.call({ action: 'tool', domain: 'build', key: 'a', file: 'a2.sh', run: `sh ${where} --fast` });
  assert.strictEqual(r.replaced, true);
  assert.strictEqual(execSync(`sh ${where}`).toString(), 'two\n');
  assert.strictEqual(toolsOf(s, 'build')[0].run, `sh ${where} --fast`);
  assert.strictEqual(toolsOf(s, 'build')[0].what, 'one', 'a field not given is kept');
  const r2 = s.call({ action: 'tool', domain: 'build', key: 'a', what: 'two now' });
  assert.strictEqual(r2.ok, true);
  assert.strictEqual(toolsOf(s, 'build')[0].what, 'two now');
  assert.strictEqual(fs.readFileSync(where, 'utf8'), '#!/bin/sh\necho two\n');
  assert.strictEqual(toolsOf(s, 'build').length, 1);
});

test('app and command tools: put, replace, no file, no store file', (t) => {
  const s = setup(t);
  let r = s.call({ action: 'tool', domain: 'build', key: 'quest', what: 'builds the quest apk', kind: 'app', where: 'quest-build', run: 'quest-build { target: "apk" }' });
  assert.strictEqual(r.ok, true, JSON.stringify(r));
  assert.strictEqual(r.tool.where, 'quest-build');
  r = s.call({ action: 'tool', domain: 'build', key: 'lint', what: 'lints the repo', kind: 'command', run: 'npm run lint' });
  assert.strictEqual(r.ok, true, JSON.stringify(r));
  assert.strictEqual(r.tool.where, '');
  assert.deepStrictEqual(r.keys, ['quest', 'lint']);
  r = s.call({ action: 'tool', domain: 'build', key: 'lint', run: 'npm run lint -- --fix' });
  assert.strictEqual(r.replaced, true);
  assert.strictEqual(toolsOf(s, 'build')[1].what, 'lints the repo');
  assert.strictEqual(toolsOf(s, 'build')[1].run, 'npm run lint -- --fix');
  assert.deepStrictEqual(s.listing(), [], 'no file for an app or a command');
  refused(s, () => s.call({ action: 'tool', domain: 'build', key: 'x', what: 'w', kind: 'app', run: 'x' }), /where/);
  refused(s, () => s.call({ action: 'tool', domain: 'build', key: 'x', what: 'w', kind: 'app', where: 'a', run: 'x', file: 'f' }), /file/);
  refused(s, () => s.call({ action: 'tool', domain: 'build', key: 'x', what: 'w', kind: 'command', run: 'x', where: 'y' }), /where/);
  refused(s, () => s.call({ action: 'tool', domain: 'build', key: 'x', what: 'w', kind: 'command' }), /run/);
  refused(s, () => s.call({ action: 'tool', domain: 'build', key: 'x', kind: 'command', run: 'x' }), /what/);
  refused(s, () => s.call({ action: 'tool', domain: 'build', key: 'x', what: 'two\nlines', kind: 'command', run: 'x' }), /one line/);
  refused(s, () => s.call({ action: 'tool', domain: 'build', key: 'x', what: 'w', kind: 'command', run: 'a'.repeat(601) }), /run: shorten or replace \(601 of 600\)/);
  refused(s, () => s.call({ action: 'tool', domain: 'build', key: 'x', what: 'w', kind: 'nope', run: 'x' }), /kind/);
});

test('a kind change starts fresh and the old stored file is swept', (t) => {
  const s = setup(t);
  s.script(s.tmp, 'a.sh', 'echo a\n');
  s.call({ action: 'tool', domain: 'build', key: 'a', what: 'a script', kind: 'script', file: 'a.sh' });
  assert.deepStrictEqual(s.listing(), ['build/', 'build/a']);
  const r = s.call({ action: 'tool', domain: 'build', key: 'a', what: 'now a command', kind: 'command', run: 'make a' });
  assert.strictEqual(r.ok, true);
  assert.deepStrictEqual(s.listing(), []);
  refused(s, () => s.call({ action: 'tool', domain: 'build', key: 'a', kind: 'script', what: 'back' }), /file/);
});

test('the library: put and remove of each kind, answers carry collection and keys', (t) => {
  const s = setup(t);
  s.script(s.tmp, 'x.sh', 'echo x\n');
  const lib = s.lib();
  const orch = { role: 'orchestrator', roots: [s.tmp] };
  let r = lib.apply({ op: 'tool.put', domain: 'build', key: 'x', what: 'x', kind: 'script', file: 'x.sh' }, orch);
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.collection, 'tools');
  assert.deepStrictEqual(r.keys, ['x']);
  r = lib.apply({ op: 'tool.put', key: 'ox', what: 'orchestrator tool', kind: 'command', run: 'node bin/ox.js' }, orch);
  assert.deepStrictEqual(r.keys, ['ox']);
  assert.deepStrictEqual(lib.read().tools.map((x) => x.key), ['ox']);
  r = lib.apply({ op: 'tool.remove', domain: 'build', key: 'x' }, orch);
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.removed, 'x');
  assert.deepStrictEqual(r.keys, []);
  assert.deepStrictEqual(s.listing(), []);
  r = lib.apply({ op: 'tool.remove', domain: 'build', key: 'x' }, orch);
  assert.strictEqual(r.ok, false);
  assert.match(r.error, /no such tool/);
  assert.strictEqual(r.collection, 'tools');
  r = lib.apply({ op: 'tool.remove', domain: 'nope', key: 'x' }, orch);
  assert.match(r.error, /no such domain/);
});

test('the board tool: remove kind tool, of a domain and of the orchestrator\'s list', (t) => {
  const s = setup(t);
  s.script(s.tmp, 'x.sh', 'echo x\n');
  s.call({ action: 'tool', domain: 'build', key: 'x', what: 'x', kind: 'script', file: 'x.sh' });
  s.call({ action: 'tool', key: 'ox', what: 'o', kind: 'script', file: 'x.sh' });
  assert.deepStrictEqual(s.listing(), ['_orchestrator/', '_orchestrator/ox', 'build/', 'build/x']);
  let r = s.call({ action: 'remove', kind: 'tool', domain: 'build', key: 'x' });
  assert.strictEqual(r.ok, true, JSON.stringify(r));
  assert.deepStrictEqual(s.listing(), ['_orchestrator/', '_orchestrator/ox']);
  r = s.call({ action: 'remove', kind: 'tool', key: 'ox' });
  assert.strictEqual(r.ok, true);
  assert.deepStrictEqual(s.listing(), []);
  refused(s, () => s.call({ action: 'remove', kind: 'tool', key: 'ox' }), /no such tool/);
  refused(s, () => s.call({ action: 'tool', key: 'x', what: 'w', kind: 'script', file: 'x.sh', bogus: 1 }), /unknown field "bogus"/);
});

test('the orchestrator\'s script lives under tools/_orchestrator and runs from there', (t) => {
  const s = setup(t);
  s.script(s.tmp, 'o.sh', '#!/bin/sh\necho orchestrator-tool\n');
  const r = s.call({ action: 'tool', key: 'o', what: 'orchestrator script', kind: 'script', file: 'o.sh' });
  assert.strictEqual(r.ok, true, JSON.stringify(r));
  const [tool] = toolsOf(s);
  assert.strictEqual(tool.where, path.join(s.tmp, '.cli_sessions', 'tools', '_orchestrator', 'o'));
  assert.strictEqual(execSync(tool.run, { cwd: s.other }).toString(), 'orchestrator-tool\n');
});

test('refusals write nothing: traversal, symlinks, too big, no file, a directory', (t) => {
  const s = setup(t);
  s.script(s.outside, 'secret.sh', 'echo secret\n');
  s.script(s.tmp, 'ok.sh', 'echo ok\n');
  fs.symlinkSync(path.join(s.outside, 'secret.sh'), path.join(s.tmp, 'link-out.sh'));
  fs.symlinkSync(path.join(s.tmp, 'ok.sh'), path.join(s.tmp, 'link-in.sh'));
  fs.mkdirSync(path.join(s.tmp, 'adir'));
  fs.writeFileSync(path.join(s.tmp, 'big.sh'), 'x'.repeat(LIMITS.toolScript + 1));
  // something already on the board, so "unchanged" means something
  s.call({ action: 'tool', domain: 'build', key: 'keep', what: 'keeps', kind: 'script', file: 'ok.sh' });
  const put = (file, key = 'new') => () => s.call({ action: 'tool', domain: 'build', key, what: 'w', kind: 'script', file });
  refused(s, put('../outside/secret.sh'), /file: .*outside your folders/);
  refused(s, put(path.join(s.outside, 'secret.sh')), /file: .*outside your folders/);
  refused(s, put('../../../../etc/hostname'), /file/);
  refused(s, put('link-out.sh'), /symbolic link/);
  refused(s, put('link-in.sh'), /symbolic link/);
  refused(s, put('adir'), /not a regular file/);
  refused(s, put('missing.sh'), /no such file/);
  refused(s, put(''), /file/);
  refused(s, put('big.sh'), new RegExp(`file: shorten or replace \\(${LIMITS.toolScript + 1} of ${LIMITS.toolScript} bytes\\)`));
  refused(s, () => s.call({ action: 'tool', domain: 'build', key: 'keep', what: 'w', kind: 'script', file: 'link-out.sh' }), /symbolic link/);
  assert.strictEqual(fs.readFileSync(path.join(s.store, 'build', 'keep'), 'utf8'), 'echo ok\n');
  // exactly the limit passes
  fs.writeFileSync(path.join(s.tmp, 'edge.sh'), 'x'.repeat(LIMITS.toolScript));
  assert.strictEqual(put('edge.sh', 'edge')().ok, true);
});

test('refusals write nothing: a symlinked directory in the path out of the root', (t) => {
  const s = setup(t);
  s.script(s.outside, 'in-dir.sh', 'echo no\n');
  fs.symlinkSync(s.outside, path.join(s.tmp, 'sneak'));
  refused(s, () => s.call({ action: 'tool', domain: 'build', key: 'n', what: 'w', kind: 'script', file: 'sneak/in-dir.sh' }), /outside your folders/);
});

test('refusals write nothing: too many (20), also for the orchestrator\'s list; a replace at 20 passes', (t) => {
  const s = setup(t);
  for (let i = 0; i < LIMITS.toolsPerDomain; i += 1) {
    assert.strictEqual(s.call({ action: 'tool', domain: 'build', key: `t${i}`, what: 'w', kind: 'command', run: `echo ${i}` }).ok, true);
    assert.strictEqual(s.call({ action: 'tool', key: `o${i}`, what: 'w', kind: 'command', run: `echo ${i}` }).ok, true);
  }
  const r = refused(s, () => s.call({ action: 'tool', domain: 'build', key: 'one-more', what: 'w', kind: 'command', run: 'x' }), /merge or remove one first \(20 of 20\)/);
  assert.strictEqual(r.keys.length, 20);
  assert.strictEqual(r.collection, 'tools');
  const ro = refused(s, () => s.call({ action: 'tool', key: 'one-more', what: 'w', kind: 'command', run: 'x' }), /merge or remove one first \(20 of 20\)/);
  assert.deepStrictEqual(ro.keys, Array.from({ length: 20 }, (_, i) => `o${i}`));
  assert.strictEqual(s.call({ action: 'tool', domain: 'build', key: 't3', run: 'echo changed' }).ok, true);
});

test('refusals write nothing: bad names, where for a script, run without the path, unknown field', (t) => {
  const s = setup(t);
  s.script(s.tmp, 'a.sh', 'echo a\n');
  const base = { action: 'tool', domain: 'build', what: 'w', kind: 'script', file: 'a.sh' };
  for (const key of ['../x', '.hidden', 'a/b', '', 'x'.repeat(41), '..']) {
    refused(s, () => s.call({ ...base, key }), /tool key/);
  }
  refused(s, () => s.call({ ...base, key: 'k', where: '/tmp/x' }), /where: the server sets it/);
  refused(s, () => s.call({ ...base, key: 'k', run: 'sh /tmp/somewhere/else' }), /run: must contain the path of the stored script \(.*tools[\\/]build[\\/]k\)/);
  refused(s, () => s.call({ ...base, key: 'k', nope: 1 }), /unknown field/);
  refused(s, () => s.call({ ...base, key: 'k', domain: 'missing' }), /no such domain/);
  refused(s, () => s.call({ ...base, key: 'k', domain: '../x' }), /domain name/);
  assert.strictEqual(s.call({ ...base, key: 'k' }).ok, true);
});

test('the owner has no roots: may remove, may not copy a script', (t) => {
  const s = setup(t);
  s.script(s.tmp, 'a.sh', 'echo a\n');
  s.call({ action: 'tool', domain: 'build', key: 'a', what: 'a', kind: 'script', file: 'a.sh' });
  s.call({ action: 'tool', key: 'oa', what: 'oa', kind: 'script', file: 'a.sh' });
  const lib = s.lib();
  refused(s, () => lib.apply({ op: 'tool.put', domain: 'build', key: 'b', what: 'w', kind: 'script', file: path.join(s.tmp, 'a.sh') }, { role: 'owner' }), /file:/);
  // the owner may patch a field
  assert.strictEqual(lib.apply({ op: 'tool.put', domain: 'build', key: 'a', what: 'owner reworded' }, { role: 'owner' }).ok, true);
  assert.strictEqual(toolsOf(s, 'build')[0].what, 'owner reworded');
  let r = lib.apply({ op: 'tool.remove', domain: 'build', key: 'a' }, { role: 'owner' });
  assert.strictEqual(r.ok, true);
  assert.deepStrictEqual(toolsOf(s, 'build'), []);
  assert.deepStrictEqual(s.listing(), ['_orchestrator/', '_orchestrator/oa']);
  r = lib.apply({ op: 'tool.remove', key: 'oa' }, { role: 'owner' });
  assert.strictEqual(r.ok, true);
  assert.deepStrictEqual(toolsOf(s), []);
  assert.deepStrictEqual(s.listing(), []);
});

test('domain rename: files move, where and run are rewritten, the tool runs from the new path', (t) => {
  const s = setup(t);
  s.script(s.tmp, 'a.sh', '#!/bin/sh\necho moved-ok\n');
  s.call({ action: 'tool', domain: 'build', key: 'a', what: 'a', kind: 'script', file: 'a.sh' });
  const old = toolsOf(s, 'build')[0].where;
  s.call({ action: 'tool', domain: 'build', key: 'a', run: `sh ${old} --x` });
  s.call({ action: 'tool', domain: 'build', key: 'c', what: 'cmd', kind: 'command', run: 'make' });
  const r = s.call({ action: 'domain', domain: 'build', rename_to: 'compile' });
  assert.strictEqual(r.ok, true, JSON.stringify(r));
  const [a, c] = toolsOf(s, 'compile');
  const now = path.join(s.store, 'compile', 'a');
  assert.strictEqual(a.where, now);
  assert.strictEqual(a.run, `sh ${now} --x`);
  assert.strictEqual(c.run, 'make');
  assert.strictEqual(execSync(a.run.replace(/ --x$/, ''), { cwd: s.other }).toString(), 'moved-ok\n');
  assert.deepStrictEqual(s.listing(), ['compile/', 'compile/a']);
});

test('domain merge: same key replaces (file too), cap checked, files move', (t) => {
  const s = setup(t);
  s.script(s.tmp, 'one.sh', 'echo from-ui\n');
  s.script(s.tmp, 'two.sh', 'echo from-build\n');
  s.call({ action: 'tool', domain: 'ui', key: 'shared', what: 'ui version', kind: 'script', file: 'one.sh' });
  s.call({ action: 'tool', domain: 'ui', key: 'only-ui', what: 'ui only', kind: 'script', file: 'one.sh' });
  s.call({ action: 'tool', domain: 'build', key: 'shared', what: 'build version', kind: 'script', file: 'two.sh' });
  const r = s.call({ action: 'domain', domain: 'ui', merge_into: 'build' });
  assert.strictEqual(r.ok, true, JSON.stringify(r));
  const tools = toolsOf(s, 'build');
  assert.deepStrictEqual(tools.map((x) => x.key), ['shared', 'only-ui']);
  assert.strictEqual(tools[0].what, 'ui version');
  assert.strictEqual(tools[0].where, path.join(s.store, 'build', 'shared'));
  assert.strictEqual(fs.readFileSync(tools[0].where, 'utf8'), 'echo from-ui\n');
  assert.strictEqual(execSync(`sh ${tools[1].run}`).toString(), 'from-ui\n');
  assert.deepStrictEqual(s.listing(), ['build/', 'build/only-ui', 'build/shared']);
  assert.strictEqual(s.records().domains.ui, undefined);
});

test('domain merge over the cap is refused and writes nothing', (t) => {
  const s = setup(t);
  for (let i = 0; i < 12; i += 1) {
    s.call({ action: 'tool', domain: 'build', key: `b${i}`, what: 'w', kind: 'command', run: 'x' });
    s.call({ action: 'tool', domain: 'ui', key: `u${i}`, what: 'w', kind: 'command', run: 'x' });
  }
  refused(s, () => s.call({ action: 'domain', domain: 'ui', merge_into: 'build' }), /merge or remove one first \(24 of 20\)/);
});

test('domain remove: its tools and files go', (t) => {
  const s = setup(t);
  s.script(s.tmp, 'a.sh', 'echo a\n');
  s.call({ action: 'tool', domain: 'build', key: 'a', what: 'a', kind: 'script', file: 'a.sh' });
  s.call({ action: 'tool', domain: 'ui', key: 'b', what: 'b', kind: 'script', file: 'a.sh' });
  assert.strictEqual(s.call({ action: 'remove', kind: 'domain', domain: 'build' }).ok, true);
  assert.deepStrictEqual(s.listing(), ['ui/', 'ui/b']);
});

test('sweep: a stray file, a stray dir, a tmp file, a symlink and an unknown domain dir go at the next write', (t) => {
  const s = setup(t);
  s.script(s.tmp, 'a.sh', 'echo a\n');
  s.call({ action: 'tool', domain: 'build', key: 'a', what: 'a', kind: 'script', file: 'a.sh' });
  fs.writeFileSync(path.join(s.store, 'build', 'stray.sh'), 'x');
  fs.writeFileSync(path.join(s.store, 'build', 'a.123.tmp'), 'x');
  fs.mkdirSync(path.join(s.store, 'build', 'strayDir'));
  fs.writeFileSync(path.join(s.store, 'build', 'strayDir', 'f'), 'x');
  fs.symlinkSync(path.join(s.outside), path.join(s.store, 'build', 'link'));
  fs.mkdirSync(path.join(s.store, 'ghost'));
  fs.writeFileSync(path.join(s.store, 'ghost', 'f'), 'x');
  fs.writeFileSync(path.join(s.store, 'loose'), 'x');
  fs.mkdirSync(path.join(s.store, '_orchestrator'));
  fs.writeFileSync(path.join(s.store, '_orchestrator', 'nobody'), 'x');
  s.script(s.outside, 'keep.me', 'x');
  // any write sweeps, not only a tool write
  assert.strictEqual(s.call({ action: 'note', text: 'hi' }).ok, true);
  assert.deepStrictEqual(s.listing(), ['build/', 'build/a'], 'the orchestrator dir had no recorded script');
  assert.ok(fs.existsSync(path.join(s.outside, 'keep.me')), 'a symlink is removed, never followed');
});

test('worker: writes its own domain\'s tool (domain omitted), copies from its cwd and its session dir', (t) => {
  const s = setup(t);
  const w = s.wk('build');
  s.script(s.wcwd, 'tool.sh', '#!/bin/sh\necho worker-tool\n');
  s.script(s.wsess, 'notes/sess.sh', 'echo sess\n');
  let r = s.call({ action: 'tool', key: 'wt', what: 'worker tool', kind: 'script', file: 'tool.sh' }, w);
  assert.strictEqual(r.ok, true, JSON.stringify(r));
  assert.deepStrictEqual(r.keys, ['wt']);
  const [t1] = toolsOf(s, 'build');
  assert.strictEqual(t1.where, path.join(s.store, 'build', 'wt'));
  assert.strictEqual(execSync(t1.run, { cwd: s.other }).toString(), 'worker-tool\n');
  r = s.call({ action: 'tool', domain: 'build', key: 'ws', what: 'from session dir', kind: 'script', file: path.join(s.wsess, 'notes/sess.sh') }, w);
  assert.strictEqual(r.ok, true, JSON.stringify(r));
  // a file in the run root, outside the worker's folders
  s.script(s.tmp, 'rootfile.sh', 'echo root\n');
  refused(s, () => s.call({ action: 'tool', key: 'rf', what: 'w', kind: 'script', file: path.join(s.tmp, 'rootfile.sh') }, w), /outside your folders/);
  refused(s, () => s.call({ action: 'tool', key: 'rf', what: 'w', kind: 'script', file: '../launch/rootfile.sh' }, w), /outside your folders/);
  assert.strictEqual(s.call({ action: 'remove', kind: 'tool', key: 'wt' }, w).ok, true);
  assert.deepStrictEqual(toolsOf(s, 'build').map((x) => x.key), ['ws']);
});

test('worker: another domain, the orchestrator\'s list, no domain: refused, nothing written', (t) => {
  const s = setup(t);
  s.script(s.wcwd, 'tool.sh', 'echo w\n');
  s.call({ action: 'tool', domain: 'ui', key: 'u', what: 'u', kind: 'command', run: 'x' });
  s.call({ action: 'tool', key: 'o', what: 'o', kind: 'command', run: 'x' });
  const w = s.wk('build');
  const args = { action: 'tool', key: 'k', what: 'w', kind: 'script', file: 'tool.sh' };
  refused(s, () => s.call({ ...args, domain: 'ui' }, w), /only the tools of its own domain/);
  refused(s, () => s.call({ ...args, domain: '_orchestrator' }, w), /only the tools of its own domain/);
  refused(s, () => s.call({ action: 'remove', kind: 'tool', domain: 'ui', key: 'u' }, w), /only the tools of its own domain/);
  refused(s, () => s.call({ action: 'remove', kind: 'tool', domain: '_orchestrator', key: 'o' }, w), /only the tools of its own domain/);
  refused(s, () => s.call(args, s.wk(undefined)), /without a domain/);
  refused(s, () => s.call({ ...args, domain: 'build' }, s.wk('')), /without a domain/);
  // a worker that names a domain which is not on the board
  refused(s, () => s.call(args, s.wk('gone')), /no such domain/);
});

test('rendering: Tools table above Entries in the domain, orchestrator\'s tools in BOARD.md, read returns them', (t) => {
  const s = setup(t);
  s.script(s.tmp, 'a.sh', 'echo a\n');
  s.call({ action: 'entry', domain: 'build', key: 'e1', text: 'an entry' });
  s.call({ action: 'tool', domain: 'build', key: 'a', what: 'a script', kind: 'script', file: 'a.sh' });
  s.call({ action: 'tool', domain: 'build', key: 'q', what: 'quest | build', kind: 'app', where: 'quest-build', run: 'quest-build {}' });
  s.call({ action: 'tool', domain: 'build', key: 'n', what: 'npm lint', kind: 'command', run: 'npm run lint' });
  s.call({ action: 'tool', key: 'o', what: 'orchestrator one', kind: 'command', run: 'node bin/o.js' });
  const dom = fs.readFileSync(path.join(s.tmp, '.cli_sessions', 'domains', 'build.md'), 'utf8');
  assert.match(dom, /## Tools \(3 of 20\)\n\| key \| what it does \| run \| where \| written \|\n/);
  assert.ok(dom.indexOf('## Tools') > dom.indexOf('## Area') && dom.indexOf('## Tools') < dom.indexOf('## Entries'));
  assert.match(dom, new RegExp(`\\| a \\| a script \\| ${path.join(s.store, 'build', 'a').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} \\|`));
  assert.match(dom, /\| quest-build \{\} \| app tool quest-build \|/);
  assert.match(dom, /quest \\\| build/);
  assert.match(dom, /\| repo command \|/);
  const board = fs.readFileSync(path.join(s.tmp, '.cli_sessions', 'BOARD.md'), 'utf8');
  assert.match(board, /\n## Orchestrator's tools \(1 of 20\)\n\| key \| what it does \| run \| where \| written \|\n\| o \| orchestrator one \| node bin\/o\.js \| repo command \|/);
  const rd = s.call({ action: 'read', domain: 'build' });
  assert.match(rd.domain, /## Tools \(3 of 20\)/);
  assert.match(rd.board, /## Orchestrator's tools \(1 of 20\)/);
  assert.doesNotMatch(dom.split('## Tools')[1].split('## Entries')[0], /check me/);
});

test('rendering: a missing stored script reads [check me]; no tools means no tools sections', (t) => {
  const s = setup(t);
  assert.doesNotMatch(fs.readFileSync(path.join(s.tmp, '.cli_sessions', 'BOARD.md'), 'utf8'), /## (Orchestrator's )?tools/i);
  assert.doesNotMatch(fs.readFileSync(path.join(s.tmp, '.cli_sessions', 'domains', 'build.md'), 'utf8'), /## Tools/);
  s.script(s.tmp, 'a.sh', 'echo a\n');
  s.call({ action: 'tool', domain: 'build', key: 'a', what: 'a script', kind: 'script', file: 'a.sh' });
  s.call({ action: 'tool', key: 'o', what: 'orch script', kind: 'script', file: 'a.sh' });
  fs.rmSync(path.join(s.store, 'build', 'a'));
  fs.rmSync(path.join(s.store, '_orchestrator', 'o'));
  const rd = s.call({ action: 'read', domain: 'build' });
  assert.match(rd.domain, /\| a \| a script \[check me\] \|/);
  assert.match(rd.board, /\| o \| orch script \[check me\] \|/);
});
