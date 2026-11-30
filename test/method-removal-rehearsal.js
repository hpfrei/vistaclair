#!/usr/bin/env node
// Rehearses the removal of a session method (docs/session-methods.md, "Removing a method"), in a temp copy of
// the repo; the real tree is only read. Not a *.test.js and not part of `npm test`.
//
//   node test/method-removal-rehearsal.js <new|current> [--keep] [--full]
//
// The same steps for both directions, driven by OWN.<direction> of src/session-methods.js:
//   1. current only: boundary check (e) in the copy, before anything is deleted.
//   2. delete what OWN lists: files, tests, the functions (from src/orchestration.js), the statement of
//      OWN.block, and the lines; a listed name that is not found is a failure (the list is stale).
//   3. look for references left dangling (a deleted path, or a deleted identifier in the masked code), then
//      `node --check` of every edited file.
//   4. run the tests. new: the whole suite (the `test` script of package.json). current: the conformance suite,
//      the present test and the method-new tests, without VISTACLAIR_METHODS (current is gone from the code).
//   --full  current: also run the whole suite in the copy and print its failures as INFORMATION (exit code
//           unaffected): the size of the test port. (For new the whole suite is run anyway.)
//
// Exit: 0 all passed, 1 a failure, 2 a usage error.

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const { lineOf, mask, functionRange, objectAfter } = require('./session-methods-text');

const REPO = path.join(__dirname, '..');
const DIRECTIONS = ['new', 'current'];
const ORCH = 'src/orchestration.js';
const USAGE = 'usage: node test/method-removal-rehearsal.js <new|current> [--keep] [--full]';

const args = process.argv.slice(2);
const keep = args.includes('--keep');
const full = args.includes('--full');
const rest = args.filter((a) => a !== '--keep' && a !== '--full');
if (rest.length !== 1 || !DIRECTIONS.includes(rest[0]) || rest.some((a) => a.startsWith('-'))) {
  console.error(USAGE);
  process.exit(2);
}
const direction = rest[0];

const failures = [];
const fail = (msg) => { failures.push(msg); console.log(`FAIL: ${msg}`); };
const out = (s = '') => console.log(s);
const started = Date.now();

// ---- the copy ------------------------------------------------------------------------------------

function sh(cmd, argv, opts = {}) {
  const r = spawnSync(cmd, argv, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, ...opts });
  if (r.status !== 0) throw new Error(`${cmd} ${argv.join(' ')} failed (${r.status}): ${(r.stderr || '').trim()}`);
  return r.stdout;
}

function makeCopy(tmp, copy) {
  fs.mkdirSync(copy);
  sh('bash', ['-c', 'set -o pipefail; git -C "$1" archive HEAD | tar -x -C "$2"', '_', REPO, copy]);
  // What differs in the working tree is rehearsed too: modified, added, untracked; deleted ones go from the copy.
  const raw = sh('git', ['-C', REPO, 'status', '--porcelain=v1', '-z', '--untracked-files=all']);
  const parts = raw.split('\0');
  const copied = [];
  const removed = [];
  for (let i = 0; i < parts.length; i++) {
    const e = parts[i];
    if (!e) continue;
    const xy = e.slice(0, 2);
    const file = e.slice(3);
    if (xy[0] === 'R' || xy[0] === 'C') {
      const old = parts[++i];
      if (xy[0] === 'R') { fs.rmSync(path.join(copy, old), { force: true }); removed.push(old); }
    }
    const src = path.join(REPO, file);
    let st = null;
    try { st = fs.lstatSync(src); } catch { /* gone */ }
    const dst = path.join(copy, file);
    if (!st || xy.includes('D')) {
      fs.rmSync(dst, { recursive: true, force: true });
      removed.push(file);
      continue;
    }
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.rmSync(dst, { recursive: true, force: true });
    if (st.isSymbolicLink()) fs.symlinkSync(fs.readlinkSync(src), dst);
    else if (st.isFile()) { fs.copyFileSync(src, dst); fs.chmodSync(dst, st.mode); }
    else continue;
    copied.push(file);
  }
  const links = [];
  let cfg = {};
  try { cfg = JSON.parse(fs.readFileSync(path.join(REPO, '.vistaclair-worktree.json'), 'utf8')); } catch { /* none */ }
  for (const l of Array.isArray(cfg.links) ? cfg.links : []) {
    const real = path.join(REPO, l);
    if (!fs.existsSync(real)) continue;
    const dst = path.join(copy, l);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.rmSync(dst, { recursive: true, force: true });
    fs.symlinkSync(real, dst);
    links.push(l);
  }
  return { copied, removed, links };
}

// ---- the recipe's lists ----------------------------------------------------------------------------

const rel = (copy, p) => path.relative(copy, p).split(path.sep).join('/');

// A listed path to the paths it names in the copy: a plain path, a directory (trailing /), or a * glob in one directory.
function expand(copy, item) {
  const isDir = item.endsWith('/');
  const clean = isDir ? item.slice(0, -1) : item;
  if (!clean.includes('*')) {
    const abs = path.join(copy, clean);
    return fs.existsSync(abs) ? [{ rel: clean, dir: isDir }] : [];
  }
  const dir = path.posix.dirname(clean);
  const re = new RegExp(`^${path.posix.basename(clean).split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('[^/]*')}$`);
  let names = [];
  try { names = fs.readdirSync(path.join(copy, dir)); } catch { /* none */ }
  return names.filter((n) => re.test(n)).sort().map((n) => ({ rel: `${dir}/${n}`, dir: false }));
}

function deleteOwn(copy, own) {
  const deleted = [];
  for (const item of [...own.files, ...own.tests]) {
    const hits = expand(copy, item);
    if (!hits.length) { fail(`stale list: ${item} matches nothing (OWN in src/session-methods.js)`); continue; }
    for (const h of hits) {
      const abs = path.join(copy, h.rel);
      const isDir = fs.lstatSync(abs).isDirectory();
      fs.rmSync(abs, { recursive: true, force: true });
      deleted.push({ rel: h.rel, dir: isDir });
      out(`  deleted ${h.rel}${isDir ? '/' : ''}`);
    }
  }
  return deleted;
}

// Whole lines covering text[a, b), the line break included.
function wholeLines(text, a, b) {
  const start = a > 0 ? text.lastIndexOf('\n', a - 1) + 1 : 0;
  const nl = text.indexOf('\n', b);
  return { start, end: nl < 0 ? text.length : nl + 1 };
}

// The code of OWN.<dir> (functions, the block statement, lines), deleted from the copy. Every range is located on
// the original text of its file and the ranges are cut together, so line numbers in the output are original ones.
// Returns the identifiers that no longer exist and the files that were edited.
function deleteCode(copy, own) {
  const edits = new Map(); // file -> [{ start, end, label }]
  const texts = new Map();
  const add = (file, r, label) => { if (!edits.has(file)) edits.set(file, []); edits.get(file).push({ ...r, label }); };
  const textOf = (file) => {
    if (!texts.has(file)) {
      const abs = path.join(copy, file);
      texts.set(file, fs.existsSync(abs) ? fs.readFileSync(abs, 'utf8') : null);
    }
    return texts.get(file);
  };
  const ids = [];
  const orch = textOf(ORCH);
  const masked = orch == null ? null : mask(orch);
  if (own.functions.length || own.block) {
    if (orch == null) fail(`stale list: ${ORCH} does not exist (functions / block of OWN)`);
  }
  if (orch != null) {
    for (const f of own.functions) {
      const r = functionRange(orch, masked, f);
      if (!r) { fail(`stale list: function ${f} is not found in ${ORCH} (OWN.functions)`); continue; }
      const lines = wholeLines(orch, r.start, r.end);
      add(ORCH, lines, `function ${f}`);
      ids.push(f);
    }
    if (own.block) {
      const re = new RegExp(`\\bconst ${own.block.replace(/[$]/g, '\\$&')} = \\{`);
      const m = re.exec(masked);
      const o = m && objectAfter(orch, masked, re);
      if (!o) fail(`stale list: the statement "const ${own.block} = {" is not found in ${ORCH} (OWN.block)`);
      else {
        const lines = wholeLines(orch, m.index, o.end);
        if (!/^\s*;?\s*\n?$/.test(orch.slice(o.end, lines.end))) fail(`${ORCH}:${lineOf(orch, o.end)}: the statement of ${own.block} does not end its line`);
        else { add(ORCH, lines, `block ${own.block}`); ids.push(own.block); }
      }
    }
  }
  for (const { file, has } of own.lines) {
    const text = textOf(file);
    if (text == null) { fail(`stale list: ${file} does not exist (lines has ${JSON.stringify(has)})`); continue; }
    let n = 0;
    let pos = 0;
    for (const l of text.split('\n')) {
      const end = pos + l.length;
      if (l.includes(has)) { add(file, { start: pos, end: Math.min(end + 1, text.length) }, `line ${JSON.stringify(has)}`); n++; }
      pos = end + 1;
    }
    if (!n) fail(`stale list: no line of ${file} contains ${JSON.stringify(has)}`);
  }
  const edited = [];
  for (const [file, list] of edits) {
    const text = texts.get(file);
    list.sort((x, y) => x.start - y.start || y.end - x.end);
    const cuts = [];
    for (const e of list) {
      const outer = cuts.find((c) => e.start >= c.start && e.end <= c.end);
      const span = `${file}:${lineOf(text, e.start)}-${lineOf(text, Math.max(e.start, e.end - 1))}`;
      out(`  deleted ${e.label}: ${span}${outer ? ` (inside ${outer.label})` : ''}`);
      if (!outer) cuts.push(e);
    }
    let next = text;
    for (const c of [...cuts].reverse()) {
      let end = c.end;
      // a blank line left on both sides of the cut: drop one
      if (next.slice(0, c.start).endsWith('\n\n') && next[end] === '\n') end++;
      next = next.slice(0, c.start) + next.slice(end);
    }
    fs.writeFileSync(path.join(copy, file), next);
    edited.push(file);
  }
  return { ids, edited };
}

// ---- dangling references -----------------------------------------------------------------------------

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\\/]/g, '\\$&');

function needlesOf(deleted) {
  const full = new Set();
  const bare = new Set(); // a .js file named without its extension, as a require: followed by a quote
  for (const d of deleted) {
    full.add(d.rel);
    full.add(path.posix.basename(d.rel));
    if (!d.dir && d.rel.endsWith('.js')) bare.add(path.posix.basename(d.rel, '.js'));
  }
  const alt = (set) => [...set].sort((a, b) => b.length - a.length).map(esc).join('|');
  return {
    full: full.size ? new RegExp(`(?<![\\w.-])(${alt(full)})(?![\\w-])`) : null,
    bare: bare.size ? new RegExp(`(?<![\\w.-])(${alt(bare)})(?=['"\`])`) : null,
  };
}

function walk(dir, exts, skipDir, acc) {
  let ents = [];
  try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return acc; }
  for (const e of ents) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name === 'node_modules' || skipDir(p)) continue;
      walk(p, exts, skipDir, acc);
    } else if (e.isFile() && exts.some((x) => e.name.endsWith(x))) acc.push(p);
  }
  return acc;
}

function scan(files, copy, needles) {
  const hits = [];
  for (const f of files) {
    let text;
    try { text = fs.readFileSync(f, 'utf8'); } catch { continue; }
    const lines = text.split('\n');
    for (let i = 0; i < lines.length; i++) {
      const m = (needles.full && lines[i].match(needles.full)) || (needles.bare && lines[i].match(needles.bare));
      if (m) hits.push({ file: rel(copy, f), line: i + 1, name: m[1], text: lines[i].trim() });
    }
  }
  return hits;
}

// The files the other methods own (their OWN.files, expanded in the copy): not scanned. Their identifiers live
// in their own module scope, so a same-named function there (the new method has its own agyOrchestratorNote)
// is not a reference to the deleted one.
function otherMethodFiles(copy, OWN) {
  const rels = [];
  for (const d of DIRECTIONS.filter((x) => x !== direction)) {
    for (const item of (OWN[d] && OWN[d].files) || []) for (const h of expand(copy, item)) rels.push({ rel: h.rel, dir: h.dir });
  }
  return (f) => { const r = rel(copy, f); return rels.some((x) => (x.dir ? r.startsWith(`${x.rel}/`) : r === x.rel)); };
}

function codeFiles(copy) {
  const code = [];
  for (const d of ['src', 'lib', 'public', 'platform/src', 'platform/public', 'bin']) {
    walk(path.join(copy, d), ['.js', '.html', '.css', '.json'], (p) => rel(copy, p) === 'public/vendor', code);
  }
  for (const f of ['server.js', 'package.json']) if (fs.existsSync(path.join(copy, f))) code.push(path.join(copy, f));
  return code.filter((f) => rel(copy, f) !== 'src/session-methods.js');
}

// A deleted identifier (a block name, a function name) still named in the masked code (comments, strings and
// template text blanked) of the shared files: a reference that now dangles.
function identifierCheck(copy, files, ids) {
  const re = new RegExp(`(?<![\\w$])(${ids.map((i) => i.replace(/[$]/g, '\\$&')).join('|')})(?![\\w$])`);
  const hits = [];
  for (const f of files) {
    let text;
    try { text = fs.readFileSync(f, 'utf8'); } catch { continue; }
    const lines = (f.endsWith('.js') ? mask(text) : text).split('\n');
    for (let i = 0; i < lines.length; i++) {
      const m = re.exec(lines[i]);
      if (m) hits.push({ file: rel(copy, f), line: i + 1, name: m[1] });
    }
  }
  return hits;
}

function danglingCheck(copy, deleted, ids, isOther) {
  const all = codeFiles(copy);
  const files = all.filter((f) => !isOther(f));
  out(`scanned ${files.length} files (src/session-methods.js, node_modules, public/vendor and the files of the other methods excluded: ${all.length - files.length})`);
  if (ids.length) {
    out(`  identifiers: ${ids.join(', ')} (masked code: comments and strings do not count)`);
    const ih = identifierCheck(copy, files, ids);
    if (!ih.length) out('  no dangling identifier');
    for (const h of ih) fail(`${h.file}:${h.line}: names ${h.name}`);
  }
  if (!deleted.length) return;
  const needles = needlesOf(deleted);
  const hits = scan(files, copy, needles);
  if (!hits.length) out('  no dangling reference to a deleted path');
  for (const h of hits) fail(`${h.file}:${h.line}: names ${h.name}`);

  const docs = [];
  for (const d of ['docs', 'platform/docs']) walk(path.join(copy, d), ['.md'], () => false, docs);
  for (const f of ['CLAUDE.md', 'README.md']) if (fs.existsSync(path.join(copy, f))) docs.push(path.join(copy, f));
  const dh = scan(docs, copy, needles);
  out('');
  out(`doc lines to update (information only): ${dh.length}`);
  const cap = 60;
  for (const h of dh.slice(0, cap)) out(`  ${h.file}:${h.line}: ${h.name}  | ${h.text.slice(0, 110)}`);
  if (dh.length > cap) {
    const per = {};
    for (const h of dh.slice(cap)) per[h.file] = (per[h.file] || 0) + 1;
    out(`  ... ${dh.length - cap} more: ${Object.entries(per).map(([f, n]) => `${f} x${n}`).join(', ')}`);
  }
}

function syntaxCheck(copy, files) {
  let ok = true;
  for (const f of files.filter((x) => x.endsWith('.js'))) {
    const r = spawnSync(process.execPath, ['--check', f], { cwd: copy, encoding: 'utf8' });
    if (r.status === 0) out(`  node --check ${f}: ok`);
    else { ok = false; fail(`node --check ${f}: ${(r.stderr || '').trim().split('\n').filter(Boolean).slice(0, 4).join(' | ')}`); }
  }
  return ok;
}

// ---- running node --test -------------------------------------------------------------------------------

function envFor(extra) {
  const env = { ...process.env };
  delete env.VISTACLAIR_METHODS;
  delete env.NODE_TEST_CONTEXT;
  return { ...env, ...extra };
}

function presentIn(copy, env) {
  const r = spawnSync(process.execPath, ['-e', "console.log(JSON.stringify(require('./test/session-methods-present').present))"], { cwd: copy, env, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`present: ${(r.stderr || '').trim().split('\n').slice(-3).join(' | ')}`);
  return JSON.parse(r.stdout.trim().split('\n').pop());
}

function runNode(argv, { cwd, env, specLog, tapFile, label }) {
  return new Promise((resolve) => {
    const full = ['--test', '--test-reporter=spec', `--test-reporter-destination=${specLog}`,
      '--test-reporter=tap', `--test-reporter-destination=${tapFile}`, ...argv.slice(1)];
    const child = spawn(process.execPath, full, { cwd, env, stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    child.stderr.on('data', (d) => { err += d; });
    const t0 = Date.now();
    const beat = setInterval(() => {
      let n = 0;
      try { n = (fs.readFileSync(specLog, 'utf8').match(/^\s*[✔✖﹣]/gm) || []).length; } catch { /* not yet */ }
      out(`  ... ${label}: running ${Math.round((Date.now() - t0) / 1000)}s, ${n} results so far`);
    }, 30000);
    child.on('close', (code, signal) => { clearInterval(beat); resolve({ code, signal, stderr: err }); });
  });
}

function parseTap(file, copy) {
  let text = '';
  try { text = fs.readFileSync(file, 'utf8'); } catch { /* none */ }
  const lines = text.split('\n');
  const sum = {};
  for (const l of lines) {
    const m = l.match(/^# (tests|pass|fail|skipped|cancelled|todo) (\d+)/);
    if (m) sum[m[1]] = Number(m[2]);
  }
  const skips = new Map();
  const failedTests = [];
  const failedFiles = new Set();
  let cur = null;
  for (const l of lines) {
    const ok = l.match(/^(\s*)(not ok|ok) \d+ - (.*)$/);
    if (ok) {
      cur = null;
      const name = ok[3];
      const sk = name.match(/^(.*?) # SKIP\b ?(.*)$/);
      if (sk) skips.set(sk[2] || '(no reason)', (skips.get(sk[2] || '(no reason)') || 0) + 1);
      if (ok[2] === 'not ok') { cur = { name: name.replace(/ # (SKIP|TODO).*$/, ''), location: '', error: '' }; failedTests.push(cur); }
      continue;
    }
    if (!cur) continue;
    const loc = l.match(/^\s+location: '(.*)'$/);
    if (loc) {
      cur.location = loc[1];
      const f = loc[1].replace(/:\d+:\d+$/, '');
      failedFiles.add(path.isAbsolute(f) ? rel(copy, f) : f);
    }
    if (cur.scalar) { // the lines of `error: |-`: the first one that is not blank
      if (/^ {4,}\S/.test(l)) { cur.error = l.trim().slice(0, 200); cur.scalar = false; continue; }
      if (!/^\s*$/.test(l)) cur.scalar = false; // another key: the error text was all blank
    }
    const er = l.match(/^\s+error: (.*)$/);
    if (er) {
      if (/^\|[-+]?$/.test(er[1])) { cur.error = ''; cur.scalar = true; } else cur.error = er[1].replace(/^'(.*)'$/, '$1').slice(0, 200);
    }
  }
  return { sum, skips, failedTests, failedFiles: [...failedFiles].sort() };
}

function tail(file, n) {
  try { return fs.readFileSync(file, 'utf8').split('\n').slice(-n - 1).join('\n').trimEnd(); } catch { return '(no spec log)'; }
}

// One `node --test` run in the copy, with its reports, the skip rule and the re-run of failing files.
// info: the run is reported but its failures do not count and failing files are not re-run.
// removed: the method that is gone; needs()-skips may name only it, and only the others may be registered.
async function testRun({ name, argv, copy, tmp, env, n, minPassed = 0, info = false, removed = null }) {
  const specLog = path.join(tmp, `r${n}.spec.log`);
  const tapFile = path.join(tmp, `r${n}.tap`);
  out('');
  out(`=== run ${n}: ${name}`);
  out(`command: node ${argv.join(' ')}`);
  out(`env: ${env.VISTACLAIR_METHODS ? `VISTACLAIR_METHODS=${env.VISTACLAIR_METHODS}` : 'VISTACLAIR_METHODS unset'}; cwd: ${copy}`);
  const r = await runNode(argv, { cwd: copy, env, specLog, tapFile, label: name });
  const tap = parseTap(tapFile, copy);
  const { sum } = tap;
  out(`result: tests ${sum.tests ?? '?'}, pass ${sum.pass ?? '?'}, fail ${sum.fail ?? '?'}, cancelled ${sum.cancelled ?? 0}, skipped ${sum.skipped ?? '?'} (exit ${r.code}${r.signal ? `, signal ${r.signal}` : ''})`);
  out(`logs: ${specLog}  ${tapFile}`);
  const runFailures = [];

  if (tap.failedTests.length) {
    out(`failing tests (${tap.failedTests.length}):`);
    for (const t of tap.failedTests.slice(0, 30)) out(`  not ok - ${t.name}${t.location ? `  [${t.location}]` : ''}${t.error ? `  ${t.error}` : ''}`);
    if (tap.failedTests.length > 30) out(`  ... ${tap.failedTests.length - 30} more`);
  }
  out('--- spec output, last 40 lines');
  out(tail(specLog, 40));
  out('---');

  // Skips by reason; one that names a method present in this run is a failure.
  const present = presentIn(copy, env);
  out(`methods registered in the copy with this env: ${JSON.stringify(present)}`);
  const byMethod = new Map();
  out('skips by reason:');
  if (!tap.skips.size) out('  (none)');
  for (const [reason, count] of [...tap.skips].sort((a, b) => b[1] - a[1])) {
    out(`  x${count}  ${reason}`);
    const m = reason.match(/^needs method (.+?) \(not registered\)/);
    if (m) for (const meth of m[1].split(',').map((s) => s.trim())) byMethod.set(meth, (byMethod.get(meth) || 0) + count);
  }
  out(`skipped by needs(): ${byMethod.size ? [...byMethod].map(([m, c]) => `${m} x${c}`).join(', ') : '(none)'}`);
  for (const [m, c] of byMethod) {
    if (present.includes(m)) runFailures.push(`run ${n}: ${c} test(s) skipped as "needs method ${m}" although ${m} is registered`);
    if (removed && m !== removed) runFailures.push(`run ${n}: ${c} test(s) skipped as "needs method ${m}"; only the removed method ${removed} may be named`);
  }
  if (removed) {
    const want = DIRECTIONS.filter((d) => d !== removed);
    if (JSON.stringify([...present].sort()) !== JSON.stringify(want)) runFailures.push(`run ${n}: registered methods are ${JSON.stringify(present)}, expected ${JSON.stringify(want)}`);
  }

  // Failing files are re-run once alone: a pass is a timing flake, not a failure.
  let flakes = 0;
  const stillFailing = [];
  if (tap.failedFiles.length) out(`failing test files: ${tap.failedFiles.join(', ')}`);
  for (const f of info ? [] : tap.failedFiles) {
    const re = spawnSync(process.execPath, ['--test', f], { cwd: copy, env, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    if (re.status === 0) { out(`re-run alone: ${f}: passed (counted as a flake)`); flakes++; } else {
      out(`re-run alone: ${f}: failed again (a failure)`);
      out(((re.stdout || '') + (re.stderr || '')).trimEnd().split('\n').slice(-25).join('\n'));
      stillFailing.push(f);
    }
  }
  if (info) out('re-runs: none (information run)');
  else if (!tap.failedFiles.length) out('re-runs: none needed');
  for (const f of stillFailing) runFailures.push(`run ${n}: ${f} fails (and failed again alone)`);

  const failedUnattributed = (sum.fail || 0) > 0 && !tap.failedFiles.length;
  if (failedUnattributed) runFailures.push(`run ${n}: ${sum.fail} failing test(s) with no file to re-run`);
  if (!sum.tests) runFailures.push(`run ${n}: no test ran (${name})`);
  else if ((sum.pass || 0) < minPassed) runFailures.push(`run ${n}: fewer than ${minPassed} passing test(s) (${name})`);
  if ((sum.cancelled || 0) > 0) runFailures.push(`run ${n}: ${sum.cancelled} cancelled test(s)`);
  if (r.code !== 0 && !tap.failedTests.length && !runFailures.length) {
    runFailures.push(`run ${n}: node exited ${r.code} with no failing test reported${r.stderr ? ` (${r.stderr.trim().split('\n').slice(-1)[0]})` : ''}`);
  }
  if (flakes) out(`${flakes} file(s) failed only under load (flake): the suite counts as passed for them`);
  if (info) {
    out(`run ${n}: information only (the exit code is not affected)${runFailures.length ? `; its problems: ${runFailures.join('; ')}` : ''}`);
    return tap;
  }
  out(runFailures.length ? `run ${n}: FAIL` : `run ${n}: ok`);
  for (const f of runFailures) failures.push(f);
  return tap;
}

function testScriptArgs(copy) {
  const pkg = JSON.parse(fs.readFileSync(path.join(copy, 'package.json'), 'utf8'));
  const script = (pkg.scripts && pkg.scripts.test) || '';
  const tokens = script.trim().split(/\s+/).map((t) => t.replace(/^"|"$/g, ''));
  if (tokens[0] !== 'node' || tokens[1] !== '--test' || tokens.length < 3) {
    fail(`the test script of package.json is not "node --test <globs>": ${JSON.stringify(script)}; update the rehearsal`);
    return null;
  }
  return tokens.slice(1);
}

// ---- the two directions ----------------------------------------------------------------------------------

async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vc-rehearsal-'));
  const copy = path.join(tmp, 'repo');
  const cleanup = () => { if (!keep) fs.rmSync(tmp, { recursive: true, force: true }); };
  process.on('SIGINT', () => { cleanup(); process.exit(130); });
  process.on('SIGTERM', () => { cleanup(); process.exit(143); });
  try {
    out(`REHEARSAL ${direction}: removal of the method "${direction}" in a temp copy (the real tree is only read)`);
    out(`direction: ${direction}`);
    out(`temp dir: ${tmp}${keep ? ' (kept: --keep)' : ' (removed at the end)'}`);
    const info = makeCopy(tmp, copy);
    out(`copy: git archive HEAD + ${info.copied.length} changed file(s) of the working tree${info.removed.length ? `, ${info.removed.length} deleted` : ''}; links: ${info.links.join(', ') || '(none)'}`);
    for (const f of info.copied) out(`  working tree: ${f}`);

    const { OWN } = require(path.join(copy, 'src', 'session-methods.js'));

    const own = { files: [], tests: [], lines: [], block: null, functions: [], ...OWN[direction] };
    let n = 0;

    if (own.functions.length) {
      await testRun({
        name: `boundary check (e) before the deletion: the functions of ${direction} alone`,
        argv: ['--test', '--test-name-pattern=\\(e\\)', 'test/session-methods-boundary.test.js'],
        copy, tmp, env: envFor({}), n: ++n, minPassed: 1,
      });
    }

    out('');
    out('deleted paths:');
    const deleted = deleteOwn(copy, own);
    if (!deleted.length) out('  (none listed)');
    out('deleted code and lines:');
    if (!own.functions.length && !own.block && !own.lines.length) out('  (none listed)');
    const { ids, edited } = deleteCode(copy, own);
    out('');
    out('dangling references:');
    danglingCheck(copy, deleted, ids, otherMethodFiles(copy, OWN));
    out('');
    out('syntax of the edited files:');
    if (!edited.length) out('  (no file edited)');
    const syntaxOk = syntaxCheck(copy, edited);

    if (!syntaxOk) out('the tests are not run: an edited file does not parse');
    else if (direction === 'new') {
      const argv = testScriptArgs(copy);
      if (argv) await testRun({ name: 'the whole suite, method new removed', argv, copy, tmp, env: envFor({}), n: ++n, minPassed: 1, removed: 'new' });
    } else {
      await testRun({
        name: `conformance, present, method-new tests; ${direction} removed, VISTACLAIR_METHODS unset`,
        argv: ['--test', 'test/session-methods-conformance.test.js', 'test/session-methods-present.test.js', 'test/method-new-*.test.js'],
        copy, tmp, env: envFor({}), n: ++n, minPassed: 1, removed: direction,
      });
      if (full) {
        const argv = testScriptArgs(copy);
        if (argv) {
          const tap = await testRun({ name: `the whole suite, method ${direction} removed (information)`, argv, copy, tmp, env: envFor({}), n: ++n, info: true });
          out('');
          out(`the test port: ${tap.sum.fail || 0} failing tests in ${tap.failedFiles.length} files (of ${tap.sum.tests ?? '?'} tests, ${tap.sum.pass ?? '?'} pass, ${tap.sum.cancelled || 0} cancelled)`);
          for (const f of tap.failedFiles) out(`  ${f}`);
        }
      }
      out('');
      out('NOT exercised by this rehearsal:');
      out(`  - the pre-build tests that drive the ${direction} method (e.g. test/orchestration.test.js) are not run:`);
      out('    in a real removal they are ported to the remaining method first (--full sizes that port).');
      out('  - the per-method settings of src/session-prefs.js still name both methods.');
    }
  } catch (e) {
    fail(`rehearsal aborted: ${e && e.stack ? e.stack.split('\n').slice(0, 4).join(' | ') : e}`);
  } finally {
    cleanup();
  }
  const secs = Math.round((Date.now() - started) / 100) / 10;
  out('');
  out('==================================================================');
  if (failures.length) {
    out(`REHEARSAL ${direction}: FAIL`);
    for (const f of [...new Set(failures)]) out(`  ${f}`);
  } else {
    out(`REHEARSAL ${direction}: PASS`);
  }
  out(`elapsed: ${secs}s`);
  process.exit(failures.length ? 1 : 0);
}

main();
