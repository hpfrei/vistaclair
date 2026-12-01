'use strict';
// A worker's first message in the new session method (B7): its row, its domain, the decisions in
// force and, after a restart, its row's resume note. Reads the board, never writes it.
// Requires only the files beside it.
//
//   workerPrompt(run, worker, { restart, lost, resume, interrupted, message }, api) -> text
//     resume: the worker continues with its own context (bringBack "continue"): a short pointer to its row.
//
// worker.method = { domain, row, touches? } (launch.js); without it the text is the worker's task.
// api = { launchDirOf(cwd), ... } (src/orchestration.js methodApi).

const fs = require('fs');
const { openRecords } = require('./records');
const { renderDomain } = require('./render');

function recordsOf(run, api) {
  try {
    const launchDir = api.launchDirOf(run.root);
    return launchDir ? { launchDir, records: openRecords(launchDir).read() } : null;
  } catch { return null; }
}

// A script tool whose stored file is not a regular file.
function scriptGone(t) {
  if (!t || t.kind !== 'script') return false;
  try { return fs.statSync(t.where).isFile() !== true; } catch { return true; }
}

// The tools of the worker's domain, one entry each (the run line verbatim); '' without any.
function toolsSection(records, domain) {
  const d = records && Object.prototype.hasOwnProperty.call(records.domains, domain) ? records.domains[domain] : null;
  const tools = d && Array.isArray(d.tools) ? d.tools : [];
  if (!tools.length) return '';
  return ['## Tools of your domain (use one before doing its steps by hand)',
    ...tools.map((t) => `- ${t.key} (${t.kind}): ${t.what}${scriptGone(t) ? ' [check me]' : ''}\n  run: ${t.run}`)].join('\n');
}

const line = (label, text) => `${label}: ${text}`;

function decisionsText(records) {
  if (!records || !records.decisions.length) return 'none';
  return records.decisions.map((d) => `- ${d.key}: ${d.text}${d.source ? ` (source: ${d.source})` : ''}`).join('\n');
}

const FOLLOW_UP_BUDGET = 4000;

// The follow-ups that arrived after the row was last written (all of them without a row time), oldest first,
// the newest kept within the budget.
function followUpsSince(worker, row) {
  const since = row && row.at ? Date.parse(row.at) : NaN;
  const list = (worker.followUps || []).filter((f) => f && (Number.isNaN(since) || Date.parse(f.at) > since));
  if (!list.length) return '';
  const heading = '## Follow-ups since your row was last written (the newest is your current task)';
  const lines = [];
  let used = heading.length;
  for (let i = list.length - 1; i >= 0; i--) {
    const l = `- ${list[i].at}, from ${list[i].from === 'owner' ? 'the owner' : 'the orchestrator'}: ${list[i].text}`;
    if (used + l.length + 1 > FOLLOW_UP_BUDGET) { lines.unshift(`- (${i + 1} older follow-up(s) left out)`); break; }
    lines.unshift(l);
    used += l.length + 1;
  }
  return [heading, ...lines].join('\n');
}

function workerPrompt(run, worker, { restart = false, lost = false, resume = false, interrupted = false, message = '' } = {}, api) {
  const m = worker.method;
  const hasMethod = !!m && typeof m.domain === 'string' && !!m.domain;
  if (resume) {
    const read = hasMethod && m.row
      ? `Read your row ${m.row} (board { action: "read", key: "${m.row}" }): its resume note says where you stopped. `
      : 'Your last report says where you stopped. ';
    return `[vistaclair resume] This session was ${interrupted ? 'interrupted (the server stopped mid-turn)' : 'paused'} and is now resumed. ${read}Check the step that was in progress (re-run a command that was cut off), then continue.${message ? `\n${message}` : ''}`;
  }
  if (!hasMethod) return worker.task;
  const board = recordsOf(run, api);
  const records = board && board.records;
  const row = records ? records.rows.find((r) => r.key === m.row) : null;
  const touches = (row && row.touches) || m.touches || [];
  const task = row ? (row.task && row.task.trim() ? row.task : row.title) : worker.task;

  const parts = [];
  parts.push([
    '## Your row',
    line('Row', `${m.row}${row ? ` — ${row.title}` : ''}`),
    line('Domain', m.domain),
    line('Touches', touches.length ? touches.join(', ') : 'none'),
    line('Check', row && row.check ? row.check : 'none on the board; ask the orchestrator what proves it done'),
  ].join('\n'));
  if (!row) parts.push(`Row ${m.row} is no longer on the board: the text below is the task you were launched with. Ask the orchestrator \`${run.orchestrator}\` before you go on.`);
  parts.push(`## Task\n${task}`);
  const tools = toolsSection(records, m.domain);
  if (tools) parts.push(tools);
  // The tools are listed above; the domain render does not repeat them.
  const shown = records && Object.prototype.hasOwnProperty.call(records.domains, m.domain)
    ? { ...records, domains: { ...records.domains, [m.domain]: { ...records.domains[m.domain], tools: [] } } }
    : records;
  const domain = records ? renderDomain(shown, m.domain, { launchDir: board.launchDir }) : null;
  parts.push(`## Your domain\n${domain ? domain.trimEnd() : `Domain ${m.domain} is not on the board (any more): ask the orchestrator.`}`);
  parts.push(`## Decisions in force\n${decisionsText(records)}`);
  if (restart) {
    const why = lost ? 'its earlier conversation could not be restored, so this is a fresh session' : 'this is a fresh restart';
    parts.push(`[vistaclair resume] You are worker \`${worker.name}\` and ${why} with a clean context. Your row's resume note follows.`);
    const note = row && typeof row.note === 'string' ? row.note.trim() : '';
    parts.push(note ? `## Resume note\n${note}` : 'Your row has no resume note: check the files of your area and the state of your row.');
    const ups = followUpsSince(worker, row);
    if (ups) parts.push(ups);
  }
  if (message && String(message).trim()) parts.push(String(message).trim());
  return parts.join('\n\n');
}

module.exports = { workerPrompt };
