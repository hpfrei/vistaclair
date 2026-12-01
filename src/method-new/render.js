'use strict';
// Renders the record file (records.js) into `.cli_sessions/BOARD.md` and `.cli_sessions/domains/<name>.md`
// (the layouts of the design, chapter 4). Pure logic: reads records, writes only those files.
// No require outside src/method-new/ except fs and path.
//
//   renderBoard(records, { name })              -> text
//   renderDomain(records, domainName, { launchDir, stat, name }) -> text | null (unknown domain)
//   writeRendered(launchDir, { name, stat })    -> { written: [...], removed: [...] } (paths relative to launchDir)
//   unusedDomains(records, weeks, now)          -> [{ name, usedAt, idleWeeks }]
//   checkMe(entry, launchDir, stat)             -> true when the entry's source file changed after the entry
//
// A table has a header line and its rows, no separator line, as in the design's samples.
// An empty section reads "(none)"; the Tools sections appear only when there is a tool. "check me" is
// appended to an entry's text, and to a script tool's text when its stored file is gone.

const fs = require('fs');
const path = require('path');
const { openRecords, LIMITS, RECORDS_DIR } = require('./records');

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

const cell = (v) => {
  const s = Array.isArray(v) ? v.join(', ') : v == null ? '' : String(v);
  const t = s.replace(/\s*[\r\n]+\s*/g, ' ').replace(/\|/g, '\\|').trim();
  return t || '-';
};
const day = (iso) => (typeof iso === 'string' ? iso.slice(0, 10) : '-') || '-';
const table = (head, rows) => (rows.length ? [`| ${head.join(' | ')} |`, ...rows.map((r) => `| ${r.map(cell).join(' | ')} |`)].join('\n') : '(none)');

// The Tools table of a list; a script whose stored file is missing reads [check me].
function toolsTable(list, stat = fs.statSync) {
  const missing = (t) => {
    if (t.kind !== 'script') return false;
    try { return !stat(t.where).isFile(); } catch { return true; }
  };
  const where = (t) => (t.kind === 'script' ? t.where : t.kind === 'app' ? `app tool ${t.where}` : 'repo command');
  return table(
    ['key', 'what it does', 'run', 'where', 'written'],
    list.map((t) => [t.key, missing(t) ? `${t.what} [check me]` : t.what, t.run, where(t), day(t.at)]),
  );
}

function renderBoard(records, opts = {}) {
  const name = opts.name || 'board';
  const rows = table(
    ['key', 'title', 'owner domain', 'touches', 'check', 'state'],
    records.rows.map((r) => [r.key, r.title, r.owner, r.touches, r.check, r.state]),
  );
  const decisions = table(
    ['key', 'decision', 'source', 'written'],
    records.decisions.map((d) => [d.key, d.text, d.source, day(d.at)]),
  );
  const items = table(
    ['key', 'question', 'blocks'],
    records.items.map((i) => [i.key, i.question, i.blocks]),
  );
  const look = table(
    ['row', 'what to look at', 'closed'],
    records.look.map((l) => [l.row, l.what, day(l.closedAt)]),
  );
  return [
    `# Board: ${name} (rendered; write through the board tool)`, '',
    '## Open rows', rows, '',
    '## Decisions in force', decisions, '',
    '## Owner items', items, '',
    '## To look at', look, '',
    ...(records.tools && records.tools.length
      ? [`## Orchestrator's tools (${records.tools.length} of ${LIMITS.toolsPerDomain})`, toolsTable(records.tools, opts.stat), '']
      : []),
  ].join('\n');
}

// True when the entry's source is a file inside launchDir whose mtime is later than the entry's date.
function checkMe(entry, launchDir, stat = fs.statSync) {
  if (!entry || typeof entry.source !== 'string' || !entry.source.trim() || !launchDir) return false;
  const written = Date.parse(entry.at);
  if (!Number.isFinite(written)) return false;
  const base = path.resolve(launchDir);
  const file = path.resolve(base, entry.source.trim());
  const rel = path.relative(base, file);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return false;
  try {
    const st = stat(file);
    return st.isFile() && st.mtimeMs > written;
  } catch {
    return false; // not a file ("board d8", "app tool quest-build"), or gone
  }
}

function renderDomain(records, domainName, opts = {}) {
  if (!Object.prototype.hasOwnProperty.call(records.domains, domainName)) return null;
  const d = records.domains[domainName];
  const area = [];
  if (d.area) area.push(d.area);
  if (d.files && d.files.length) area.push(`Files: ${d.files.join(', ')}`);
  const entries = table(
    ['key', 'true now', 'source', 'written'],
    d.entries.map((e) => [e.key, checkMe(e, opts.launchDir, opts.stat) ? `${e.text} [check me]` : e.text, e.source, day(e.at)]),
  );
  return [
    `# Domain: ${domainName} (rendered; write through the domain tool)`, '',
    '## Area', area.length ? area.join('\n') : '(none)', '',
    ...(d.tools && d.tools.length ? [`## Tools (${d.tools.length} of ${LIMITS.toolsPerDomain})`, toolsTable(d.tools, opts.stat), ''] : []),
    `## Entries (${d.entries.length} of ${LIMITS.entriesPerDomain})`, entries, '',
  ].join('\n');
}

function writeIfChanged(file, text) {
  try { if (fs.readFileSync(file, 'utf8') === text) return false; } catch { /* absent: write it */ }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, file);
  return true;
}

// Renders the whole record: BOARD.md and one file per domain; a domains/*.md without a domain is removed.
function writeRendered(launchDir, opts = {}) {
  const records = openRecords(launchDir).read();
  const dir = path.join(launchDir, RECORDS_DIR);
  const name = opts.name || path.basename(path.resolve(launchDir));
  const written = [];
  const removed = [];
  const rel = (f) => path.relative(launchDir, f);
  const board = path.join(dir, 'BOARD.md');
  if (writeIfChanged(board, renderBoard(records, { name, stat: opts.stat }))) written.push(rel(board));
  const domDir = path.join(dir, 'domains');
  for (const dn of Object.keys(records.domains)) {
    const f = path.join(domDir, `${dn}.md`);
    if (writeIfChanged(f, renderDomain(records, dn, { launchDir, stat: opts.stat }))) written.push(rel(f));
  }
  let present = [];
  try { present = fs.readdirSync(domDir); } catch { /* no domains directory yet */ }
  for (const f of present) {
    if (!f.endsWith('.md')) continue;
    if (Object.prototype.hasOwnProperty.call(records.domains, f.slice(0, -3))) continue;
    fs.rmSync(path.join(domDir, f), { force: true });
    removed.push(rel(path.join(domDir, f)));
  }
  return { written, removed };
}

// Domains not used for `weeks` weeks: offered to the owner for removal.
function unusedDomains(records, weeks, now = Date.now()) {
  const t = now instanceof Date ? now.getTime() : now;
  const out = [];
  for (const [name, d] of Object.entries(records.domains)) {
    const used = Date.parse(d.usedAt);
    if (!Number.isFinite(used)) { out.push({ name, usedAt: '', idleWeeks: null }); continue; }
    if (t - used >= weeks * WEEK_MS) out.push({ name, usedAt: d.usedAt, idleWeeks: Math.floor((t - used) / WEEK_MS) });
  }
  return out;
}

module.exports = { renderBoard, renderDomain, writeRendered, unusedDomains, checkMe };
