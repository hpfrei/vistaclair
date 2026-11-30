'use strict';
// A worker's first message in the new session method (B7): its row, its domain, the decisions in
// force and, after a restart, its row's resume note. Reads the board, never writes it.
// Requires only the files beside it.
//
//   workerPrompt(run, worker, { restart, lost, message }, api) -> text
//
// worker.method = { domain, row, touches? } (launch.js); without it the text is the worker's task.
// api = { launchDirOf(cwd), ... } (src/orchestration.js methodApi).

const { openRecords } = require('./records');
const { renderDomain } = require('./render');

function recordsOf(run, api) {
  try {
    const launchDir = api.launchDirOf(run.root);
    return launchDir ? { launchDir, records: openRecords(launchDir).read() } : null;
  } catch { return null; }
}

const line = (label, text) => `${label}: ${text}`;

function decisionsText(records) {
  if (!records || !records.decisions.length) return 'none';
  return records.decisions.map((d) => `- ${d.key}: ${d.text}${d.source ? ` (source: ${d.source})` : ''}`).join('\n');
}

function workerPrompt(run, worker, { restart = false, lost = false, message = '' } = {}, api) {
  const m = worker.method;
  if (!m || typeof m.domain !== 'string' || !m.domain) return worker.task;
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
  const domain = records ? renderDomain(records, m.domain, { launchDir: board.launchDir }) : null;
  parts.push(`## Your domain\n${domain ? domain.trimEnd() : `Domain ${m.domain} is not on the board (any more): ask the orchestrator.`}`);
  parts.push(`## Decisions in force\n${decisionsText(records)}`);
  if (restart) {
    const why = lost ? 'its earlier conversation could not be restored, so this is a fresh session' : 'this is a fresh restart';
    parts.push(`[vistaclair resume] You are worker \`${worker.name}\` and ${why} with a clean context. Your row's resume note follows.`);
    const note = row && typeof row.note === 'string' ? row.note.trim() : '';
    parts.push(note ? `## Resume note\n${note}` : 'Your row has no resume note: check the files of your area and the state of your row.');
  }
  if (message && String(message).trim()) parts.push(String(message).trim());
  return parts.join('\n\n');
}

module.exports = { workerPrompt };
