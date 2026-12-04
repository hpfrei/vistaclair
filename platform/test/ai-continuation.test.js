// ai.prompt after an output-token-limit continuation: `text` is the whole answer, `json` parses from it,
// `continued` says it happened; a run still cut off returns json:null + stopReason, never a partial.
// The caller's `effort` / `maxOutputTokens` reach the engine call. No model is called: the spawned
// CLI is a stub that prints what `claude -p` prints in the requested --output-format.
//   node --test platform/test/ai-continuation.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-cont-'));
process.env.TMPDIR = tmp;
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const { core } = require('../src/apps/core-services');
const aiService = require('../src/apps/ai-service');
const platformSettings = require('../src/apps/platform-settings');
const spendGate = require('../src/apps/spend-gate');
const spendLedger = require('../src/apps/spend-ledger');
const { buildClaudeArgs } = require('../../src/utils');
const appDir = fs.realpathSync(fs.mkdtempSync(path.join(tmp, 'app-')));

const FULL = JSON.stringify({ title: 'Episode 74', segments: ['intro', 'body with "quotes" and a long middle', 'outro'], n: 3 });
const CUT = 40;
const HEAD = FULL.slice(0, CUT);
const TAIL = FULL.slice(CUT);

// One assistant event per content block, as the CLI emits them (same message.id, stop_reason on each).
const block = (id, stop, content) => ({ type: 'assistant', message: { id, role: 'assistant', stop_reason: stop, content: [content] } });
const turn = (id, stop, text, thinking) => [
  ...(thinking ? [block(id, stop, { type: 'thinking', thinking: '' })] : []),
  block(id, stop, { type: 'text', text }),
];
const stream = (turns, last) => [
  { type: 'system', subtype: 'init' },
  ...turns.flat(),
  { type: 'result', subtype: 'success', is_error: false, result: last, stop_reason: null },
].map((e) => JSON.stringify(e)).join('\n') + '\n';

// What the CLI prints: in text format only the final turn's text, in stream-json every event.
function cliOutput(args, turns) {
  const lastText = turns[turns.length - 1].find((e) => e.message.content[0].type === 'text').message.content[0].text;
  return args.includes('stream-json') ? stream(turns, lastText) : `${lastText}\n`;
}

async function run(turns, params = {}) {
  const seen = [];
  const saved = { spawn: core.spawnClaude, build: core.buildClaudeArgs, get: platformSettings.get,
    auth: spendGate.authorize, tap: spendGate.tapActive, clear: spendGate.clearMarker, rec: spendLedger.recordSession };
  platformSettings.get = () => undefined;
  spendGate.authorize = () => ({ ok: true });
  spendGate.tapActive = () => true;
  spendGate.clearMarker = () => {};
  spendLedger.recordSession = () => {};
  core.buildClaudeArgs = buildClaudeArgs; // the real arg builder: which output format the call asks for matters
  core.spawnClaude = (args, opts) => {
    const { EventEmitter } = require('events');
    seen.push({ args, extraEnv: opts.extraEnv });
    const proc = new EventEmitter();
    proc.stdout = new EventEmitter(); proc.stderr = new EventEmitter();
    proc.stdin = { write() {}, end() {} };
    setImmediate(() => { proc.stdout.emit('data', Buffer.from(cliOutput(args, turns))); proc.emit('exit', 0); });
    return proc;
  };
  try { return { res: await aiService.aiPrompt('demo', appDir, { message: 'write it', ...params }), seen }; } finally {
    core.spawnClaude = saved.spawn; core.buildClaudeArgs = saved.build; platformSettings.get = saved.get;
    spendGate.authorize = saved.auth; spendGate.tapActive = saved.tap; spendGate.clearMarker = saved.clear; spendLedger.recordSession = saved.rec;
  }
}
const flag = (args, name) => { const i = args.indexOf(name); return i < 0 ? undefined : args[i + 1]; };

test('a run that hit max_tokens mid-JSON and continued: text is the whole output, json parses', async () => {
  const turns = [turn('m1', 'max_tokens', HEAD, true), turn('m2', 'end_turn', TAIL)];
  const { res } = await run(turns, { expectJson: true });
  assert.equal(res.text, FULL);
  assert.deepEqual(res.json, JSON.parse(FULL));
  assert.equal(res.continued, 1);
  assert.ok(!res.truncated);
  assert.ok(!res.repaired, 'parsed straight from the stitched text, not repaired');
});

test('two continuations are stitched in order', async () => {
  const turns = [turn('m1', 'max_tokens', FULL.slice(0, 20)), turn('m2', 'max_tokens', FULL.slice(20, 60)), turn('m3', 'end_turn', FULL.slice(60))];
  const { res } = await run(turns, { expectJson: true });
  assert.equal(res.text, FULL);
  assert.equal(res.continued, 2);
  assert.deepEqual(res.json, JSON.parse(FULL));
});

test('a plain run is unchanged: no continued / truncated field', async () => {
  const { res } = await run([turn('m1', 'end_turn', FULL)], { expectJson: true });
  assert.equal(res.text, FULL);
  assert.deepEqual(res.json, JSON.parse(FULL));
  assert.ok(!('continued' in res) && !('truncated' in res) && !('error' in res));
});

test('an earlier tool turn is not part of the answer (only a max_tokens chain is stitched)', async () => {
  const turns = [turn('m1', 'tool_use', 'Let me look at the file.'), turn('m2', 'end_turn', 'Done.')];
  const { res } = await run(turns);
  assert.equal(res.text, 'Done.');
  assert.ok(!('continued' in res));
});

test('still cut off after the continuation: json null, truncated, stopReason, an error — no repair, no partial json', async () => {
  const turns = [turn('m1', 'max_tokens', HEAD, true), turn('m2', 'max_tokens', TAIL.slice(0, 10))];
  const { res, seen } = await run(turns, { expectJson: true });
  assert.equal(res.json, null);
  assert.equal(res.truncated, true);
  assert.equal(res.stopReason, 'max_tokens');
  assert.match(res.error, /output-token limit/);
  assert.equal(res.text, HEAD + TAIL.slice(0, 10), 'the text so far is still returned');
  assert.equal(seen.length, 1, 'no JSON-repair call on a cut-off output');
});

test('a text-only call cut off says so too', async () => {
  const { res } = await run([turn('m1', 'max_tokens', 'half an ans')]);
  assert.equal(res.text, 'half an ans');
  assert.equal(res.truncated, true);
  assert.equal(res.stopReason, 'max_tokens');
});

test('effort and maxOutputTokens reach the engine call; absent by default', async () => {
  const { seen: [s] } = await run([turn('m1', 'end_turn', 'ok')], { effort: 'low', maxOutputTokens: 8000 });
  assert.equal(flag(s.args, '--effort'), 'low');
  assert.equal(s.extraEnv.CLAUDE_CODE_MAX_OUTPUT_TOKENS, '8000');
  const { seen: [d] } = await run([turn('m1', 'end_turn', 'ok')]);
  assert.ok(!d.args.includes('--effort'));
  assert.ok(!('CLAUDE_CODE_MAX_OUTPUT_TOKENS' in d.extraEnv) || d.extraEnv.CLAUDE_CODE_MAX_OUTPUT_TOKENS === undefined);
});

test('a bad effort or maxOutputTokens is refused before any call', async () => {
  for (const bad of [{ effort: 'turbo' }, { maxOutputTokens: 0 }, { maxOutputTokens: 1.5 }, { maxOutputTokens: '8000' }, { maxOutputTokens: 10_000_000 }]) {
    await assert.rejects(() => run([turn('m1', 'end_turn', 'ok')], bad), /effort must be|maxOutputTokens must be/);
  }
});

test('stdout that is plain text (no events) is the answer as before', () => {
  const { buildRunResult } = require('../src/apps/ai-run-output');
  assert.deepEqual(buildRunResult('  hello\n'), { text: 'hello', continued: 0, truncated: false, stopReason: null });
});
