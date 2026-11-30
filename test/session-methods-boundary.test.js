// Guard: the session-method boundary (docs/session-methods.md). Two methods
// ("current", registered in place in src/orchestration.js, and "new", in
// src/method-new/) share the code base, and the one rule is that no shared
// file knows which method is which: the only questions asked are the
// POINTS of src/session-methods.js, asked through methodOf() in the listed
// functions of src/orchestration.js. Each check below is a pure function over
// { files: Map<relPath, text>, ... } returning "file:line: why" strings; a
// real-repo test asserts none, and a self-test proves each one fires.
//
//   a  methodOf( is called only in the functions named by POINTS[k].askedIn
//   b  no shared file mentions the new method's paths / stores (markers)
//   c  no shared file compares a method name to a string literal
//   d  both methods have the same members: META + POINTS
//   e  a function that belongs to the current method alone is used only
//      inside the CURRENT block and inside the other own functions
//
// Shared files: every .js under src/, lib/, public/, platform/src/ plus
// server.js, except the registry, src/method-new/, public/method-new-*.js,
// public/vendor/ and node_modules. (bin/ is not scanned: the baseline script
// measures both methods.)
//
//   node --test test/session-methods-boundary.test.js

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { META, POINTS, OWN, createMethods } = require('../src/session-methods');
const { present, needs } = require('./session-methods-present');

const ROOT = path.join(__dirname, '..');
const ORCH = 'src/orchestration.js';
const MARKERS = ['method-new', '.cli_sessions', 'records.json', 'BOARD.md'];

// ---- reading the shared files ----------------------------------------------

function isShared(rel) {
  if (!rel.endsWith('.js')) return false;
  if (rel === 'src/session-methods.js') return false;
  if (rel.startsWith('src/method-new/')) return false;
  if (/^public\/method-new-[^/]*\.js$/.test(rel)) return false;
  if (rel.startsWith('public/vendor/')) return false;
  if (rel.split('/').includes('node_modules')) return false;
  return true;
}

function walk(dir, out) {
  for (const e of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
    if (e.name === 'node_modules') continue;
    const rel = `${dir}/${e.name}`;
    if (e.isDirectory()) walk(rel, out);
    else if (isShared(rel)) out.push(rel);
  }
}

function sharedFiles() {
  const rels = [];
  for (const d of ['src', 'lib', 'public', 'platform/src']) walk(d, rels);
  if (isShared('server.js')) rels.push('server.js');
  return new Map(rels.sort().map((r) => [r, fs.readFileSync(path.join(ROOT, r), 'utf8')]));
}

// ---- text helpers ------------------------------------------------------------

const lineOf = (text, idx) => text.slice(0, idx).split('\n').length;

// The text with comments, string contents and template text blanked (same
// length, newlines kept), so braces and identifiers can be matched safely.
// Code inside `${ }` of a template stays visible; regex literals are
// recognised by the usual "follows an operator" rule.
function mask(text) {
  const out = text.split('');
  const blank = (a, b) => { for (let k = a; k < b; k++) if (out[k] !== '\n') out[k] = ' '; };
  const stack = [];                         // 'expr' frames: brace depth inside a ${ }
  let i = 0;
  let prev = '';                            // last significant char in code
  const n = text.length;
  const template = (from) => {              // from = index after the backtick or '}'; returns when in code again
    let j = from;
    while (j < n) {
      if (text[j] === '\\') { j += 2; continue; }
      if (text[j] === '`') { blank(from, j); return j + 1; }
      if (text[j] === '$' && text[j + 1] === '{') { blank(from, j + 2); stack.push(0); return j + 2; }
      j++;
    }
    blank(from, n);
    return n;
  };
  while (i < n) {
    const c = text[i];
    const d = text[i + 1];
    if (c === '/' && d === '/') { const e = text.indexOf('\n', i); const end = e < 0 ? n : e; blank(i, end); i = end; continue; }
    if (c === '/' && d === '*') { const e = text.indexOf('*/', i + 2); const end = e < 0 ? n : e + 2; blank(i, end); i = end; continue; }
    if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < n && text[j] !== c && text[j] !== '\n') j += text[j] === '\\' ? 2 : 1;
      blank(i + 1, j);
      i = j + 1; prev = c; continue;
    }
    if (c === '`') { i = template(i + 1); prev = '`'; continue; }
    if (c === '/' && (prev === '' || '(,=:[!&|?{};+-*%<>~^'.includes(prev))) {
      let j = i + 1;
      let cls = false;
      while (j < n && text[j] !== '\n' && (cls || text[j] !== '/')) {
        if (text[j] === '\\') j++;
        else if (text[j] === '[') cls = true;
        else if (text[j] === ']') cls = false;
        j++;
      }
      blank(i + 1, j);
      i = j + 1; prev = '/'; continue;
    }
    if (stack.length) {
      if (c === '{') stack[stack.length - 1]++;
      else if (c === '}') {
        if (stack[stack.length - 1] === 0) { stack.pop(); out[i] = ' '; i = template(i + 1); prev = '`'; continue; }
        stack[stack.length - 1]--;
      }
    }
    if (!/\s/.test(c)) prev = c;
    i++;
  }
  return out.join('');
}

// Index of the bracket closing the one at `open` (in masked text), or -1.
function matching(masked, open) {
  const pairs = { '{': '}', '(': ')', '[': ']' };
  const o = masked[open];
  const c = pairs[o];
  let depth = 0;
  for (let i = open; i < masked.length; i++) {
    if (masked[i] === o) depth++;
    else if (masked[i] === c && --depth === 0) return i;
  }
  return -1;
}

// { start, end } of the object literal whose `{` is the first one after `re`
// matched in `text` (end = index just past the closing brace), or null.
function objectAfter(text, masked, re) {
  const m = re.exec(masked);
  if (!m) return null;
  const open = m.index + m[0].length - 1;
  const close = matching(masked, open);
  return close < 0 ? null : { start: open, end: close + 1 };
}

const CURRENT_RE = /\bconst CURRENT = \{/;

// The CURRENT block of one file: { start, end } or null.
const currentBlock = (text, masked = mask(text)) => objectAfter(text, masked, CURRENT_RE);

// Top-level keys of the object literal text[start, end).
function keysOf(text, masked, { start, end }) {
  const keys = [];
  let depth = 0;
  let segFrom = start + 1;
  const take = (to) => {
    const m = masked.slice(segFrom, to);
    const raw = text.slice(segFrom, to);
    const q = /^\s*(['"])([\w$-]+)\1\s*:/.exec(raw);
    const k = q ? q[2] : (/^\s*(?:async\s+|get\s+|set\s+)?\*?\s*([A-Za-z_$][\w$]*)\s*(?::|\(|$)/.exec(m) || [])[1];
    if (k) keys.push(k);
  };
  for (let i = start + 1; i < end; i++) {
    const c = masked[i];
    if (c === '{' || c === '(' || c === '[') depth++;
    else if (c === '}' || c === ')' || c === ']') {
      if (depth === 0 && i === end - 1) { take(i); break; }
      depth--;
    } else if (c === ',' && depth === 0) { take(i); segFrom = i + 1; }
  }
  return keys;
}

// The object a method module exports: `module.exports = {` or the first
// `return {` (a function (api) => object).
function methodKeys(text) {
  const masked = mask(text);
  const obj = objectAfter(text, masked, /module\.exports\s*=\s*\{/) || objectAfter(text, masked, /\breturn\s*\{/);
  return obj ? keysOf(text, masked, obj) : null;
}

const methodName = (text) => (/\bname:\s*(['"])([^'"]+)\1/.exec(text) || [])[2] || null;

// ---- (a) methodOf( call sites --------------------------------------------------

const FN_LINE = /^ {2}(?:async )?function (\w+)\s*\(/;

function checkMethodOfCalls({ files, points, orch = ORCH }) {
  const bad = [];
  const asked = new Map();                      // function name -> point
  for (const [k, p] of Object.entries(points)) for (const f of p.askedIn) asked.set(f, k);
  const called = new Set();
  for (const [rel, text] of files) {
    const lines = text.split('\n');
    let fn = null;
    lines.forEach((line, i) => {
      if (rel === orch) { const m = FN_LINE.exec(line); if (m) fn = m[1]; }
      if (!line.includes('methodOf(')) return;
      if (/\bconst methodOf =/.test(line)) return;
      if (rel !== orch) { bad.push(`${rel}:${i + 1}: methodOf( called outside ${orch}`); return; }
      if (!fn || !asked.has(fn)) { bad.push(`${rel}:${i + 1}: methodOf( called in ${fn ? `${fn}()` : 'no function'}, which no POINTS[k].askedIn names`); return; }
      called.add(fn);
    });
  }
  for (const [f, k] of asked) {
    if (!called.has(f)) bad.push(`${orch}: POINTS.${k}.askedIn names ${f}() but it has no methodOf( call`);
  }
  return bad;
}

// ---- (b) markers ---------------------------------------------------------------

function checkMarkers({ files, markers = MARKERS }) {
  const bad = [];
  for (const [rel, text] of files) {
    text.split('\n').forEach((line, i) => {
      for (const m of markers) if (line.includes(m)) bad.push(`${rel}:${i + 1}: mentions "${m}" (a shared file must not know the new method's paths)`);
    });
  }
  return bad;
}

// ---- (c) method-name comparisons -----------------------------------------------

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function checkNameComparisons({ files, names }) {
  const bad = [];
  if (!names.length) return bad;
  const lit = `(['"\`])(${names.map(esc).join('|')})\\1`;
  const id = '(?:[\\w$]+\\.)*[\\w$]*method[\\w$]*(?:\\([^()]*\\))?(?:\\.name)?';
  const op = '\\s*(?:===|==|!==|!=)\\s*';
  const res = [new RegExp(`${id}${op}${lit}`, 'i'), new RegExp(`${lit}${op}${id}`, 'i')];
  for (const [rel, text] of files) {
    text.split('\n').forEach((line, i) => {
      for (const re of res) {
        const m = re.exec(line);
        if (m) { bad.push(`${rel}:${i + 1}: compares a method name to a literal (\`${m[0].trim()}\`); ask a POINT through methodOf() instead`); break; }
      }
    });
  }
  return bad;
}

// ---- (d) same members ----------------------------------------------------------

function checkSameMembers({ currentText, newText, meta, points }) {
  const bad = [];
  const want = [...meta, ...Object.keys(points)].sort();
  const cm = mask(currentText);
  const block = currentBlock(currentText, cm);
  if (!block) return [`${ORCH}: no "const CURRENT = {" block found`];
  const cur = keysOf(currentText, cm, block).sort();
  const neu = methodKeys(newText);
  if (!neu) return [`src/method-new/index.js: no exported object literal found`];
  const diff = (label, have, line) => {
    const missing = want.filter((k) => !have.includes(k));
    const extra = have.filter((k) => !want.includes(k));
    if (missing.length || extra.length) bad.push(`${line}: ${label} members differ from META + POINTS: missing [${missing.join(', ')}], extra [${extra.join(', ')}]`);
  };
  diff('CURRENT', cur, `${ORCH}:${lineOf(currentText, block.start)}`);
  diff('new method', neu.sort(), 'src/method-new/index.js:1');
  return bad;
}

// ---- (e) functions that belong to the current method alone ------------------------

// { start, end } of `function f(...) { ... }` (from the line start) or null.
function functionRange(text, masked, f) {
  const m = new RegExp(`\\bfunction\\s+${esc(f)}\\s*\\(`).exec(masked);
  if (!m) return null;
  const openParen = m.index + m[0].length - 1;
  const closeParen = matching(masked, openParen);
  if (closeParen < 0) return null;
  const open = masked.indexOf('{', closeParen);
  const close = open < 0 ? -1 : matching(masked, open);
  if (close < 0) return null;
  return { start: text.lastIndexOf('\n', m.index) + 1, end: close + 1 };
}

function checkOwnFunctions({ files, ownFunctions }) {
  const bad = [];
  for (const [rel, text] of files) {
    const masked = mask(text);
    const skip = [];
    const cb = currentBlock(text, masked);
    if (cb) skip.push(cb);
    const ranges = new Map();
    for (const f of ownFunctions) {
      const r = functionRange(text, masked, f);
      if (r) { ranges.set(f, r); skip.push(r); }
    }
    for (const f of ownFunctions) {
      for (const m of text.matchAll(new RegExp(`\\b${esc(f)}\\b`, 'g'))) {
        if (skip.some((r) => m.index >= r.start && m.index < r.end)) continue;
        bad.push(`${rel}:${lineOf(text, m.index)}: ${f} belongs to the current method alone; it may be used only in the CURRENT block and in other own functions`);
      }
    }
  }
  return bad;
}

// ---- the real repo ---------------------------------------------------------------

const files = sharedFiles();
const orchText = files.get(ORCH);
// The new method's text only when it is registered (its files may be deleted: docs/session-methods.md).
const newText = needs('new') ? null : fs.readFileSync(path.join(ROOT, 'src/method-new/index.js'), 'utf8');
const realNames = () => {
  const mk = mask(orchText);
  const block = currentBlock(orchText, mk);
  const cur = block ? methodName(orchText.slice(block.start, block.end)) : null;
  return [cur, methodName(newText)].filter(Boolean);
};
const fail = (list) => assert.deepStrictEqual(list, [], `\n${list.join('\n')}\n`);

test('the shared file list is sane', () => {
  assert.ok(files.has(ORCH), 'src/orchestration.js is scanned');
  assert.ok(files.has('server.js') && files.has('public/core.js') && files.has('platform/src/apps/index.js'));
  for (const rel of files.keys()) assert.ok(isShared(rel), rel);
  assert.ok(!files.has('src/session-methods.js'));
  assert.ok(![...files.keys()].some((r) => r.startsWith('src/method-new/') || r.startsWith('public/vendor/')));
  assert.ok(files.size > 100, `only ${files.size} files scanned`);
});

test('(a) methodOf( is called only in the functions POINTS names', () => {
  fail(checkMethodOfCalls({ files, points: POINTS }));
});

test('(b) no shared file mentions a marker of the new method', () => {
  fail(checkMarkers({ files }));
});

test('(c) no shared file compares a method name to a literal', () => {
  fail(checkNameComparisons({ files, names: present }));
});

test('(c) the registered method names are current and new', { skip: needs('current', 'new') }, () => {
  const names = realNames();
  assert.deepStrictEqual(names.sort(), ['current', 'new'], 'registered method names');
});

test('(d) both methods have the members META + POINTS', { skip: needs('current', 'new') }, () => {
  fail(checkSameMembers({ currentText: orchText, newText, meta: META, points: POINTS }));
});

test('(d) the registry accepts both methods as they are written', { skip: needs('current') }, () => {
  const cm = mask(orchText);
  const cur = keysOf(orchText, cm, currentBlock(orchText, cm));
  assert.deepStrictEqual(cur.sort(), [...META, ...Object.keys(POINTS)].sort());
});

test('(d) the registry accepts both methods as they are written (new part)', { skip: needs('new') }, () => {
  const dataHome = fs.mkdtempSync(path.join(require('os').tmpdir(), 'methods-boundary-'));
  try {
    const methods = createMethods({ dataHome, coreRoot: ROOT, env: {} });
    const mod = require('../src/method-new');
    const neu = typeof mod === 'function' ? mod({ dataHome, coreRoot: ROOT }) : mod;
    assert.ok(methods.register(neu));
  } finally {
    fs.rmSync(dataHome, { recursive: true, force: true });
  }
});

test('(e) functions of the current method alone are used only inside it', () => {
  fail(checkOwnFunctions({ files, ownFunctions: OWN.current.functions }));
});

// ---- self-tests: each check fires on one bad input ---------------------------------

const F = (o) => new Map(Object.entries(o));
const PTS = { oneSessionKind: { id: 'B1', askedIn: ['openCli', 'askMode'], type: 'boolean' } };
const ORCH_OK = [
  'function createOrchestration() {',
  '  const methodOf = (r) => methods.of(r);',
  '  async function askMode() {',
  '    return methodOf(x);',
  '  }',
  '  async function openCli() {',
  '    return methodOf(y);',
  '  }',
  '}',
].join('\n');

test('self (a): fires on a call in another function, another file, or a missing call', () => {
  assert.deepStrictEqual(checkMethodOfCalls({ files: F({ [ORCH]: ORCH_OK }), points: PTS }), []);
  const other = ORCH_OK.replace('  async function openCli() {', '  function prepareRun() {\n    methodOf(run);\n  }\n  async function openCli() {');
  const r1 = checkMethodOfCalls({ files: F({ [ORCH]: other }), points: PTS });
  assert.strictEqual(r1.length, 1);
  assert.match(r1[0], /^src\/orchestration\.js:\d+: methodOf\( called in prepareRun\(\)/);
  const r2 = checkMethodOfCalls({ files: F({ [ORCH]: ORCH_OK, 'src/x.js': 'a();\nmethodOf(z);\n' }), points: PTS });
  assert.deepStrictEqual(r2, ['src/x.js:2: methodOf( called outside src/orchestration.js']);
  const r3 = checkMethodOfCalls({ files: F({ [ORCH]: ORCH_OK.replace('return methodOf(y);', 'return 1;') }), points: PTS });
  assert.strictEqual(r3.length, 1);
  assert.match(r3[0], /openCli\(\) but it has no methodOf\( call/);
});

test('self (b): fires on each marker, comments included', () => {
  assert.deepStrictEqual(checkMarkers({ files: F({ 'src/a.js': 'const x = 1;\n' }) }), []);
  for (const m of MARKERS) {
    const r = checkMarkers({ files: F({ 'src/a.js': `const x = 1;\n// see ${m}\n` }) });
    assert.strictEqual(r.length, 1, m);
    assert.match(r[0], new RegExp(`^src/a\\.js:2: mentions "${esc(m)}"`));
  }
});

test('self (c): fires on method-name comparisons, not on unrelated ones', () => {
  const names = ['current', 'new'];
  const hit = (src) => checkNameComparisons({ files: F({ 'src/a.js': src }), names }).length;
  assert.strictEqual(hit("if (run.method === 'new') {}"), 1);
  assert.strictEqual(hit('if (opts.method != "current") {}'), 1);
  assert.strictEqual(hit("if ('new' === method) {}"), 1);
  assert.strictEqual(hit("if (methodOf(run).name == 'current') {}"), 1);
  assert.strictEqual(hit("if (chosenMethod.name !== 'new') {}"), 1);
  assert.strictEqual(hit("if (act === 'new') {}"), 0);
  assert.strictEqual(hit("if (lifecycle === 'current') {}"), 0);
  assert.strictEqual(hit("if (run.method === 'other') {}"), 0);
  assert.strictEqual(hit("const m = run.method || 'new';"), 0);
});

const CUR = "  const CURRENT = { name: 'current', label: 'C', detail: 'd', oneSessionKind: false };\n";
const NEW = "module.exports = { name: 'new', label: 'N', detail: 'd', oneSessionKind: true };\n";

test('self (d): fires when a method has a missing or an extra member', () => {
  const ok = checkSameMembers({ currentText: CUR, newText: NEW, meta: META, points: PTS });
  assert.deepStrictEqual(ok, []);
  const extra = CUR.replace('oneSessionKind: false', "oneSessionKind: false, cardX() { return { a: 1 }; }");
  const r1 = checkSameMembers({ currentText: extra, newText: NEW, meta: META, points: PTS });
  assert.strictEqual(r1.length, 1);
  assert.match(r1[0], /CURRENT members differ.*extra \[cardX\]/);
  const r2 = checkSameMembers({ currentText: CUR, newText: NEW.replace(', oneSessionKind: true', ''), meta: META, points: PTS });
  assert.strictEqual(r2.length, 1);
  assert.match(r2[0], /new method members differ.*missing \[oneSessionKind\]/);
  const fn = "module.exports = (api) => { const x = { y: 1 };\n return { name: 'new', label: `a,b`, detail: 'x, y', oneSessionKind, }; };";
  assert.deepStrictEqual(checkSameMembers({ currentText: CUR, newText: fn, meta: META, points: PTS }), []);
});

test('self (e): fires on a stray use of an own function, not on CURRENT or own bodies', () => {
  const orch = [
    'function createOrchestration() {',
    "  const CURRENT = { name: 'current', cardX, cardY: cardY };",
    '  function cardX(a = { b: 1 }) {',
    "    return cardY('}');",
    '  }',
    '  function cardY() { return 1; }',
    '}',
  ].join('\n');
  const own = ['cardX', 'cardY'];
  assert.deepStrictEqual(checkOwnFunctions({ files: F({ [ORCH]: orch }), ownFunctions: own }), []);
  const r = checkOwnFunctions({ files: F({ [ORCH]: orch, 'src/other.js': 'a();\ncardX();\n' }), ownFunctions: own });
  assert.strictEqual(r.length, 1);
  assert.match(r[0], /^src\/other\.js:2: cardX belongs to the current method alone/);
  const r2 = checkOwnFunctions({ files: F({ [ORCH]: `${orch}\nfunction later() { cardY(); }\n` }), ownFunctions: own });
  assert.strictEqual(r2.length, 1);
  assert.match(r2[0], /^src\/orchestration\.js:8: cardY/);
  assert.deepStrictEqual(checkOwnFunctions({ files: F({ 'src/other.js': 'cardX();' }), ownFunctions: [] }), []);
});
