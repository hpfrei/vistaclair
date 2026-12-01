'use strict';
// Helper tools of an orchestration run (docs/session-tools.md): the files of
// a `tools/` folder in a session's working directory, listed in the start
// prompt of every session of the run, one line each: run line, description.
// No folder or no tool: an empty block (the prompt stays as it was).

const fs = require('fs');
const path = require('path');

const MAX_TOOLS = 40;
const MAX_CHARS = 3000;
const MAX_DESC = 160;

// extension -> the command that runs it
const RUNNERS = { '.sh': 'bash', '.mjs': 'node', '.js': 'node', '.py': 'python3' };

const HEADER = 'Helper tools (tools/ of your working directory; use one before typing its steps):';

// The first comment line after an optional shebang ('#' or '//'), or ''.
function describe(file) {
  let head;
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const buf = Buffer.alloc(2048);
      head = buf.subarray(0, fs.readSync(fd, buf, 0, buf.length, 0)).toString('utf8');
    } finally { fs.closeSync(fd); }
  } catch { return ''; }
  const lines = head.split(/\r?\n/);
  let i = 0;
  if (lines[0] && lines[0].startsWith('#!')) i = 1;
  const m = /^\s*(?:#|\/\/)(?!!)\s?(.*)$/.exec(lines[i] || '');
  if (!m) return '';
  return m[1].trim().replace(/\s+/g, ' ').slice(0, MAX_DESC);
}

// [{ rel, run, desc }] sorted by relative path: the tool files at the top
// level of `<cwd>/tools` and one folder down; dotfiles and other extensions
// are ignored. [] when there is no such folder.
function listTools(cwd) {
  if (!cwd) return [];
  const base = path.join(cwd, 'tools');
  const out = [];
  const scan = (dir, rel, depth) => {
    let ents;
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      if (e.name.startsWith('.')) continue;
      const abs = path.join(dir, e.name);
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) { if (depth === 0) scan(abs, r, 1); continue; }
      const runner = RUNNERS[path.extname(e.name)];
      if (!runner) continue;
      let ok = e.isFile();
      if (e.isSymbolicLink()) { try { ok = fs.statSync(abs).isFile(); } catch { ok = false; } }
      if (!ok) continue;
      out.push({ rel: r, run: `${runner} tools/${r}`, desc: describe(abs) });
    }
  };
  scan(base, '', 0);
  return out.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
}

// The block for a start prompt: '' without tools; else HEADER and one line per
// tool ("<run line> — <description>"), at most MAX_TOOLS tools and MAX_CHARS
// characters; the rest is one line "N more: ls tools/".
function toolsBlock(cwd) {
  const tools = listTools(cwd);
  if (!tools.length) return '';
  const lines = tools.map(t => (t.desc ? `${t.run} — ${t.desc}` : t.run));
  const more = (n) => `${n} more: ls tools/`;
  const fits = (n) => {
    const shown = lines.slice(0, n);
    const all = [HEADER, ...shown, ...(n < lines.length ? [more(lines.length - n)] : [])];
    return all.join('\n').length <= MAX_CHARS;
  };
  let n = Math.min(lines.length, MAX_TOOLS);
  while (n > 0 && !fits(n)) n--;
  return [HEADER, ...lines.slice(0, n), ...(n < lines.length ? [more(lines.length - n)] : [])].join('\n');
}

// A prompt with the tools block of `cwd` appended (unchanged without one).
function withTools(prompt, cwd) {
  const block = toolsBlock(cwd);
  return block ? `${prompt}\n\n${block}` : prompt;
}

module.exports = { toolsBlock, withTools, listTools, MAX_TOOLS, MAX_CHARS };
