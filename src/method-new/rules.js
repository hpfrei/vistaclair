'use strict';
// The two rules of the new session method: the close rule (checkReport, B8) and the
// edit rule (editDecision, B9). Pure logic: no require outside src/method-new/ except
// fs and path; the orchestration passes what it knows in `api` (methodApi).
//
//   checkReport(run, worker, report, api)      -> null, or the refusal text of a done report
//   editDecision(run, { role, abs, tool }, api) -> null (allowed), or the deny text

const path = require('path');
const { openRecords, RECORDS_DIR } = require('./records');

// A path is inside itself; '..' or another root (absolute relative) is outside.
function isInside(dir, root) {
  if (!dir || !root) return false;
  const rel = path.relative(root, dir);
  return !rel.startsWith('..') && !path.isAbsolute(rel);
}

// A done report needs the worker's row closed. "verified" is the setting doneNeedsVerified's
// business (src/session-prefs.js), not this rule's. A worker without a row (restored from an
// older run) is never refused for it.
function checkReport(run, worker, report, api) {
  if (!report || report.status !== 'done') return null;
  const row = worker?.method?.row;
  if (!row) return null;
  let rows;
  try {
    rows = openRecords(api.launchDirOf(run.root)).read().rows || [];
  } catch (e) {
    return `done needs your row ${row} closed, and the board cannot be read (${e.message}): report blocked with this error.`;
  }
  if (!rows.some(r => r.key === row)) return null;
  return `done needs your row closed first: call board { action: "close_row", key: "${row}" } (a check only the owner's eyes can confirm adds look: "<what the owner should look at>"; it counts as done, not yet seen). Then report done again.`;
}

function editDecision(run, { role, abs, tool }, api) {
  if (abs.split(path.sep).includes(RECORDS_DIR)) {
    return `${abs} belongs to the board (.cli_sessions/): its files are written by the board tool alone. Use board (action read, row, close_row, decision, entry, note) instead of ${tool}.`;
  }
  const orchestrator = role === 'orchestrator';
  if (orchestrator && (isInside(abs, run.runDir) || isInside(abs, api.orchestratorDir(run)))) return null;
  const b = api.busyLaunchDir(run, abs);
  if (b) {
    return `${abs} lies in ${b.dir}, where another session is running (${b.sessions.join(', ')}). Do not edit it from this run: file a change request for that directory, or ask the owner.`;
  }
  if (!orchestrator) return null;
  if (run.orchestratorEngine === 'agy') {
    return `The orchestrator on agy does not edit project files (${abs}). Delegate this change to a worker with launch_cli.`;
  }
  const names = api.runningWorkers(run);
  if (names.length) {
    return `The orchestrator edits project files only while no worker runs (running: ${names.join(', ')}) (${abs}). Delegate this change to a worker with launch_cli, or message the worker that owns it.`;
  }
  if ((run.refreshes || 0) > 0) {
    return `The orchestrator edits project files only before its first refresh (this session follows refresh #${run.refreshes}) (${abs}). Delegate this change to a worker with launch_cli, or message the worker that owns it.`;
  }
  return null;
}

module.exports = { checkReport, editDecision };
