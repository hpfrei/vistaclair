// Text helpers that locate code in a source file, shared by test/session-methods-boundary.test.js and
// test/method-removal-rehearsal.js. Plain module (not a test): every function works on text, comments and
// strings are blanked first (mask) so braces and identifiers match safely.

'use strict';

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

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

module.exports = { esc, lineOf, mask, matching, objectAfter, CURRENT_RE, currentBlock, functionRange };
