'use strict';
// The new method's handover texts, seed state, recap and pause texts (members B10-B15 of
// src/session-methods.js). Its notes live on the board (records.js, tool.js): the orchestrator's
// resume note is the board's note without a row, a worker's is the note of its row. Reads the board;
// writes it only through the `board` tool (callTool) and writes one marker file (carryAnswer).
// Requires only fs, path and the files beside it.

const fs = require('fs');
const path = require('path');
const { openRecords, RECORDS_DIR } = require('./records');
const { renderBoard } = require('./render');
const { callTool } = require('./tool');

const BOARD_FILE = 'BOARD.md';
const CARRY_FILE = 'carry-over.json';
const NOTE_MAX = 4000;
const RECAP_MAX = 5000;

const launchDirOf = (run, api) => {
  try { return api.launchDirOf(run.root) || null; } catch { return null; }
};
const boardFileOf = (launchDir) => path.join(launchDir, RECORDS_DIR, BOARD_FILE);

// The run's board: { launchDir, records, boardFile }, or null when there is no launch directory or it cannot be read.
function boardOf(run, api) {
  try {
    const launchDir = launchDirOf(run, api);
    if (!launchDir) return null;
    return { launchDir, records: openRecords(launchDir).read(), boardFile: boardFileOf(launchDir) };
  } catch { return null; }
}

const blank = (s) => typeof s !== 'string' || !s.trim();
const noteOf = (b) => (b && !blank(b.records.orchestratorNote) ? b.records.orchestratorNote.trim() : '');

// The orchestrator's note has been handed over (to the warm-up or the seed): clear it. Only when it holds something.
function clearNote(run, api) {
  try {
    const b = boardOf(run, api);
    if (!b || blank(b.records.orchestratorNote)) return;
    callTool(run, { role: 'orchestrator', worker: null }, 'board', { action: 'note', text: '' }, api);
  } catch { /* the note stays; the next refresh replaces it */ }
}

const NOTE_CALL = 'board { action: "note", text: "…" }';

function refresh(run, api) {
  const r = run.refreshing || {};
  const who = r.reason === 'auto' ? `Your context is at ${r.pct}% of its compaction threshold: Vistaclair is refreshing you before it compacts`
    : r.reason === 'compaction' ? 'You have just compacted: Vistaclair is refreshing you' : 'The owner is refreshing you';
  return [
    `[vistaclair pause] ${who} (refresh #${r.n || 1}). This session will be replaced by a fresh orchestrator with a clean context that continues run ${run.runId} from the board and your resume note. Workers keep running; their reports, events and messages wait for your successor. Launch nothing and message no one now.`,
    '1. Bring the board up to date with the board tool: the state of every open row, the decisions in force (a "ruled out" is a decision: "not X, because Y"), the owner items.',
    `2. Then write your resume note: ${NOTE_CALL} (no row; at most ${NOTE_MAX.toLocaleString('en-US')} characters). It holds only what the board does not: promises to the owner (including anything promised "later" or "at the end"), suspicions and hypotheses, questions you asked the owner that are still unanswered, the next steps. The server puts it into your successor's seed; the next refresh replaces it.`,
    'Reply PAUSED.',
  ].join('\n');
}

// What the orchestrator's resume note leaves out: nothing written at all. The re-ask, or null.
function gaps(run, api) {
  const b = boardOf(run, api);
  if (!b || !blank(b.records.orchestratorNote)) return null;
  return `[vistaclair pause] Your resume note is not written: call ${NOTE_CALL} (no row; at most ${NOTE_MAX.toLocaleString('en-US')} characters: promises to the owner, suspicions, unanswered owner questions, next steps), then reply PAUSED.`;
}

function final(run) {
  return `[vistaclair pause] Every worker of run ${run.runId} is paused. Bring the board up to date and write your resume note with ${NOTE_CALL} (no row; at most ${NOTE_MAX.toLocaleString('en-US')} characters): promises to the owner, suspicions, unanswered owner questions, the next steps — what the board does not hold. Reply PAUSED.`;
}

function relay(run, names) {
  return [
    '[vistaclair pause] The owner is pausing this run (for example for a reboot). It will be resumed later from the board and the resume notes.',
    `1. Now send each running worker (${names.map((n) => `\`${n}\``).join(', ')}) its pause instructions with SendMessage: what to finish (a productive edit in progress), what to drop (tests, probes, builds, validation — they are re-run after the resume), to write its row's resume note with board { action: "note", text } (done, open, next, changed files) and report "paused".`,
    '2. Launch nothing new. Then stop and wait: you will be told when every worker is paused.',
  ].join('\n');
}

function warmup(run, api) {
  const b = boardOf(run, api);
  const note = noteOf(b);
  const where = b ? b.boardFile : 'the board (board { action: "read" })';
  const paused = run.workers.filter((w) => w.paused).map((w) => `\`${w.name}\``);
  const text = [
    `[vistaclair resume] Run ${run.runId} was paused and is now resumed. Read the board (${where}), the domains its open rows name, and your resume note below.`,
    `## Your resume note\n${note || '(none written)'}`,
    paused.length
      ? `Warm up the run: for each paused worker (${paused.join(', ')}) call resume_worker with mode "continue" (it keeps its own context) or "fresh" (a clean session from its row, its resume note and its domain — use it when its note and its reported files disagree, or it looked confused before the pause), and a message saying what to do first. Never relaunch a paused worker's task with launch_cli.`
      : 'No worker is paused: continue the run from the board.',
  ].join('\n');
  clearNote(run, api);
  return text;
}

function fresh(run, seed, { reason, refresh: rf, unanswered = 0 } = {}, api) {
  const b = boardOf(run, api);
  const where = b ? b.boardFile : 'the board (board { action: "read" })';
  const first = unanswered ? `${unanswered} owner message(s) went unanswered by your predecessor: they head ${seed} ("Unanswered owner messages"). Handle them first — answer or act on each before anything else.` : null;
  const paused = run.workers.filter((w) => w.paused).length;
  const warm = 'Warm up the run: resume each paused worker with resume_worker (mode "continue" keeps its context, "fresh" starts it clean from its row, its resume note and its domain), with a message saying what to do first. Never relaunch a paused worker\'s task with launch_cli.';
  let text;
  if (!rf) {
    text = [
      `[vistaclair resume] You are a fresh orchestrator session continuing orchestration run ${run.runId} with a clean context; the previous orchestrator session was ${reason}.`,
      ...(first ? [first] : []),
      `Read ${seed} first — it holds the original request, the owner's messages, every worker's state, brief, last report and your predecessor's resume note — then ${where} and the domains its open rows name.`,
      'Judge the board against the reports and the workers\' folders rather than trusting it blindly.',
      paused ? `Then ${warm.charAt(0).toLowerCase()}${warm.slice(1)}` : 'Then continue the run from the board.',
    ].join(' ');
  } else {
    const why = rf.reason === 'auto' ? `your context reached ${rf.pct}% of its compaction threshold`
      : rf.reason === 'compaction' ? 'you compacted' : 'the owner asked for it';
    text = [
      `[vistaclair resume] You are a fresh orchestrator session taking over orchestration run ${run.runId} after refresh #${rf.n} (${why}), with a clean context. Same address, same workers.`,
      ...(first ? [first] : []),
      `1. Read ${seed} first (Vistaclair wrote it at the swap: the owner's messages, your predecessor's last replies and resume note, the open owner items, every worker's state and open items, all events since the last refresh), then ${where} and the domains its open rows name.`,
      '2. Call list_workers (one short line per worker, closed ones too; list_workers({ detail: ["<address>", …] }) or detail "open" gives the full entries of just those workers).',
      '3. Reconcile: where the board disagrees with the server\'s records and events, the records and events win — correct the board with the board tool.',
      '4. Act on the events and messages that arrived since your predecessor\'s board update (they come with this prompt; some may already be on the board).',
      ...(paused ? [`5. ${warm}`] : []),
      `${paused ? 6 : 5}. Then reply to the owner with a short takeover note — "Taken over after refresh #${rf.n}: N workers running, M open items, next: …" — and add an owner item (owner_items add) for each mismatch you found between the board and the records.`,
    ].join('\n');
  }
  clearNote(run, api);
  return text;
}

// A worker's row has a resume note written since the pause began, or this text.
function workerGap(run, w, since, api) {
  const rowKey = w && w.method && w.method.row;
  if (!rowKey) return null;
  const b = boardOf(run, api);
  const row = b && b.records.rows.find((r) => r.key === rowKey);
  if (!row) return null;
  if (blank(row.note) || Date.parse(row.at) < since) {
    return `[vistaclair pause] Your row ${rowKey}'s resume note is not written since the pause began: call ${NOTE_CALL} (at most ${NOTE_MAX.toLocaleString('en-US')} characters: Done, Open, Next, Changed files), then report status "paused".`;
  }
  return null;
}

// The carry-over: open work an earlier run left in its TODO.md / NOTES.md, offered by the start modal as a question
// (never typed in the owner's name). The marker <launch dir>/.cli_sessions/carry-over.json holds the owner's answers,
// { answers: { <earlier run id>: { answer, at, run } } }; a marker of any other shape counts as answered for every run.
const markerOf = (launchDir) => path.join(launchDir, RECORDS_DIR, CARRY_FILE);
function readMarker(launchDir) {
  const file = markerOf(launchDir);
  if (!fs.existsSync(file)) return { exists: false, answers: {} };
  try {
    const m = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (m && typeof m === 'object' && m.answers && typeof m.answers === 'object' && !Array.isArray(m.answers)) return { exists: true, answers: m.answers };
  } catch { /* unreadable: as an old marker */ }
  return { exists: true, answers: null };
}
const dateOf = (createdAt) => (/^\d{4}-\d\d-\d\d/.test(String(createdAt || '')) ? String(createdAt).slice(0, 10) : 'at an unknown time');

// null, or the offer for a start in `cwd`: the newest earlier run with open rows or a resume section whose orchestrator
// is gone and that the owner has not answered about, while the launch directory's board is still empty. Writes nothing.
function carryOffer(cwd, api) {
  try {
    const launchDir = api.launchDirOf(cwd);
    if (!launchDir) return null;
    const rec = openRecords(launchDir).read();
    if (rec.rows.length || rec.decisions.length || rec.items.length || rec.look.length || Object.keys(rec.domains).length || !blank(rec.orchestratorNote)) return null;
    const marker = readMarker(launchDir);
    if (!marker.answers) return null;
    const from = (api.earlierRuns({ cwd }) || []).find((e) => (e.open > 0 || e.resume) && !e.alive && !marker.answers[e.runId]);
    if (!from) return null;
    return {
      from: from.runId, open: from.open, startedAt: from.createdAt || null,
      question: `This directory has open work from run ${from.runId} (${from.open} open rows, started ${dateOf(from.createdAt)}). Carry it onto the board?`,
    };
  } catch { return null; }
}

// The owner's answer { from, answer: 'yes' | 'no', withPrompt }: written to the marker; for a yes, the platform message
// that asks the new orchestrator to carry the open work over (without the closing wait when the owner's start has a prompt).
function carryAnswer(run, { from, answer, withPrompt } = {}, api) {
  try {
    if (answer !== 'yes' && answer !== 'no') return null;
    const launchDir = launchDirOf(run, api);
    if (!launchDir || typeof from !== 'string') return null;
    const marker = readMarker(launchDir);
    if (marker.answers) {
      const dir = path.join(launchDir, RECORDS_DIR);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(markerOf(launchDir), JSON.stringify({ answers: { ...marker.answers, [from]: { answer, at: new Date().toISOString(), run: run.runId } } }, null, 2));
      api.excludeFromGit(dir);
    }
    if (answer !== 'yes') return null;
    const e = (api.earlierRuns(run) || []).find((x) => x.runId === from);
    if (!e) return null;
    return `[vistaclair carry-over] The owner agreed to carry over the open work of the earlier run ${from} (started ${dateOf(e.createdAt)}). Read its orchestrator's ${e.todo} (${e.open} open row(s)) and ${e.notes}${e.resume ? ' (with a `## Resume` section)' : ''} once, then write onto the board with the board tool: each open row as a row (title, task, check; leave out what is done or dropped) and each decision still in force as a decision. Copy no history; those files are not read again.${withPrompt ? '' : ' Then wait for the owner\'s first message.'}`;
  } catch { return null; }
}

const handover = { refresh, gaps, warmup, fresh, relay, final, workerGap, carryOffer, carryAnswer };

// What a seed (RESTART.md) reports about the run's state.
function seedState(run, { dir, refresh: rf } = {}, api) {
  const b = boardOf(run, api);
  const note = noteOf(b);
  return {
    where: b ? `Read next: ${b.boardFile}, then the domains its open rows name.` : 'Read next: the board (board { action: "read" }), then the domains its open rows name.',
    noteFresh: !!note,
    resume: note || null,
    noRequest: '(not recorded — see the owner messages below and the board)',
    state: () => null,
    workerLine: (w) => (w.method && w.method.row ? `- Row: ${w.method.row}, domain ${w.method.domain}` : null),
  };
}

// The board, clipped, in an orchestrator's recap.
function recapState(run, d, api) {
  try {
    const launchDir = launchDirOf(run, api);
    if (!launchDir) return [];
    const boardFile = boardFileOf(launchDir);
    const text = renderBoard(openRecords(launchDir).read(), { name: path.basename(launchDir) });
    return [`Board (${boardFile}):`, text.length > RECAP_MAX ? `${text.slice(0, RECAP_MAX)}\n… [clipped: read ${boardFile}]` : text];
  } catch (e) {
    return [`Board: (cannot be read: ${e.message})`];
  }
}

const eventsHint = 'update the board';

function workerPause(run, w, { why } = {}) {
  const row = w && w.method && w.method.row;
  const note = row
    ? `Then write your row's resume note with the board tool: ${NOTE_CALL} (at most ${NOTE_MAX.toLocaleString('en-US')} characters): Done: …, Open: …, Next: …, Changed files: ….`
    : 'Then put your resume note (done, open, next, changed files) into the report\'s summary.';
  const text = [
    '[vistaclair pause] The owner is pausing this session. Finish the edit in progress; drop tests, probes, builds and validation (they are re-run after the resume). Start no new subagent.',
    note,
    `Before replying, report status "paused" with the \`report\` tool (summary: your resume note in two lines).`,
  ].join('\n');
  return why
    ? `${text}\n[vistaclair restart] ${why}: when you have written the note and reported, the server starts a fresh session of you (same address, folder and branch) that continues from ${row ? 'your row, its resume note and your domain\'s entries' : 'your brief and your report'}. Nothing else changes for your orchestrator.`
    : text;
}

const sessionFlags = Object.freeze({ folderNotes: false });

module.exports = { handover, seedState, recapState, eventsHint, workerPause, sessionFlags };
