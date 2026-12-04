// What an aiPrompt run answered, built from the stdout of `claude -p --output-format stream-json`.
//
// Text format prints only the FINAL turn. When a turn stops at the output-token limit the CLI
// resumes ("Output token limit hit. Resume directly…") and the next turn carries the rest, so the
// final turn alone starts mid-sentence (or mid-JSON). Here the turns are rebuilt from the events:
// one assistant turn = the events sharing a message.id (one event per content block); the answer =
// the last turn plus every directly preceding turn that stopped at max_tokens.
//
// buildRunResult(stdout) → { text, continued, truncated, stopReason }
//   text        the whole answer, stitched
//   continued   how many turns were stitched onto the answer (0 = a single turn)
//   truncated   true when the last turn itself still ended at the output-token limit
//   stopReason  the last turn's stop_reason (null when the stream gave none)
// Stdout that carries no stream events (older host, plain text) is the answer as it is.

function parseEvents(stdout) {
  const events = [];
  for (const line of String(stdout || '').split('\n')) {
    const s = line.trim();
    if (!s.startsWith('{')) continue;
    try {
      const ev = JSON.parse(s);
      if (ev && typeof ev.type === 'string') events.push(ev);
    } catch { /* a stray non-event line */ }
  }
  return events;
}

function turnsOf(events) {
  const turns = [];
  let byId = new Map();
  for (const ev of events) {
    if (ev.type !== 'assistant' || !ev.message || ev.parent_tool_use_id) continue;
    const m = ev.message;
    const key = m.id || `anon-${turns.length}`;
    let t = byId.get(key);
    if (!t || (!m.id && t !== turns[turns.length - 1])) {
      t = { text: '', stopReason: null };
      byId.set(key, t);
      turns.push(t);
    }
    for (const b of Array.isArray(m.content) ? m.content : []) {
      if (b && b.type === 'text' && typeof b.text === 'string') t.text += b.text;
    }
    if (m.stop_reason) t.stopReason = m.stop_reason;
  }
  return turns;
}

function buildRunResult(stdout) {
  const events = parseEvents(stdout);
  if (!events.length) return { text: String(stdout || '').trim(), continued: 0, truncated: false, stopReason: null };
  const turns = turnsOf(events);
  const result = [...events].reverse().find((e) => e.type === 'result');
  if (!turns.length) {
    return { text: String(result?.result ?? '').trim(), continued: 0, truncated: false, stopReason: result?.stop_reason || null };
  }
  let first = turns.length - 1;
  while (first > 0 && turns[first - 1].stopReason === 'max_tokens') first--;
  const last = turns[turns.length - 1];
  const stopReason = last.stopReason || result?.stop_reason || null;
  return {
    text: turns.slice(first).map((t) => t.text).join('').trim(),
    continued: turns.length - 1 - first,
    truncated: stopReason === 'max_tokens',
    stopReason,
  };
}

// The caller's controls over a run. effort: the CLI's own levels (`claude --effort`); maxOutputTokens:
// an integer cap, sent as CLAUDE_CODE_MAX_OUTPUT_TOKENS. Both optional; returns { effort?, maxOutputTokens? }.
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
const MAX_OUTPUT_TOKENS_LIMIT = 128000;

function runControls(params) {
  const out = {};
  const effort = params?.effort;
  if (effort !== undefined && effort !== null) {
    if (!EFFORTS.includes(effort)) throw new Error(`effort must be one of ${EFFORTS.join(', ')}`);
    out.effort = effort;
  }
  const cap = params?.maxOutputTokens;
  if (cap !== undefined && cap !== null) {
    if (!Number.isInteger(cap) || cap < 1 || cap > MAX_OUTPUT_TOKENS_LIMIT) {
      throw new Error(`maxOutputTokens must be an integer from 1 to ${MAX_OUTPUT_TOKENS_LIMIT}`);
    }
    out.maxOutputTokens = cap;
  }
  return out;
}

module.exports = { buildRunResult, runControls, parseEvents, EFFORTS, MAX_OUTPUT_TOKENS_LIMIT };
