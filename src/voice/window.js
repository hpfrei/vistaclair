// The voice middleman's live window (docs/voice-middleman.md): per member
// (sessId) a short rolling list of what the member just did, filled from the
// `sdk:event` broadcasts from the moment audio is on. At most 40 lines or 6 kB
// per member; a line older than 15 minutes is dropped. It never reads
// transcript.jsonl or sdk:history: the live events are the only source.

const MAX_LINES = 40;
const MAX_BYTES = 6000;
const MAX_AGE_MS = 15 * 60 * 1000;
const VOICE_HINT_AT = '\n\n[voice]';

const oneLine = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
const clip = (s, n) => { const t = oneLine(s); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };

// A tool's one short argument: the command, the path, the pattern.
function shortArg(input) {
  if (!input || typeof input !== 'object') return '';
  for (const k of ['command', 'file_path', 'path', 'pattern', 'url', 'query', 'description', 'prompt']) {
    if (typeof input[k] === 'string' && input[k]) return clip(input[k], 80);
  }
  const first = Object.values(input).find(v => typeof v === 'string' && v);
  return first ? clip(first, 80) : '';
}

function blocksOf(msg) {
  const c = msg?.message?.content;
  if (typeof c === 'string') return [{ type: 'text', text: c }];
  return Array.isArray(c) ? c : [];
}

function resultText(block) {
  const c = block?.content;
  if (typeof c === 'string') return c;
  return Array.isArray(c) ? c.filter(b => b?.type === 'text').map(b => b.text).join(' ') : '';
}

// One sdk:event envelope → [{ kind, text }] lines (kind: assistant | tool | error | user | state | turn-end).
function linesOf(env, lastState) {
  const ev = env?.ev;
  const out = [];
  if (!ev || typeof ev !== 'object') return out;
  if (ev.sdk) {
    const m = ev.sdk;
    if (m.parent_tool_use_id) return out;   // a subagent's own work is not the member's
    if (m.type === 'assistant') {
      const text = oneLine(blocksOf(m).filter(b => b?.type === 'text').map(b => b.text).join(' '));
      if (text) out.push({ kind: 'assistant', text: clip(text, 300) });
      for (const b of blocksOf(m)) if (b?.type === 'tool_use') out.push({ kind: 'tool', text: `tool ${b.name}${shortArg(b.input) ? ` ${shortArg(b.input)}` : ''}` });
    } else if (m.type === 'user') {
      for (const b of blocksOf(m)) if (b?.type === 'tool_result' && b.is_error) out.push({ kind: 'error', text: `tool error: ${clip(resultText(b), 160)}` });
    } else if (m.type === 'result') {
      out.push({ kind: 'turn-end', text: `turn end${m.is_error ? ' (error)' : ''}`, ok: !m.is_error, result: clip(m.result, 300) });
    }
  } else if (ev.user) {
    const u = ev.user;
    if (u.pending || u.cancelled) return out;
    const text = oneLine(String(u.text ?? '').split(VOICE_HINT_AT)[0]);
    if (text) out.push({ kind: 'user', text: u.from ? `message from ${clip(u.from, 40)}: ${clip(text, 200)}` : `owner: ${clip(text, 200)}` });
  } else if (ev.platform?.kind === 'status' && typeof ev.platform.state === 'string') {
    if (ev.platform.state !== lastState) out.push({ kind: 'state', text: `state ${ev.platform.state}`, state: ev.platform.state });
  }
  return out;
}

function createWindow({ now = Date.now } = {}) {
  const members = new Map();   // sessId → { lines: [{ at, kind, text }], seq, state, bytes }

  const get = (sessId) => {
    let m = members.get(sessId);
    if (!m) { m = { lines: [], seq: 0, state: null, bytes: 0 }; members.set(sessId, m); }
    return m;
  };

  function trim(m) {
    const cut = now() - MAX_AGE_MS;
    while (m.lines.length && (m.lines[0].at < cut || m.lines.length > MAX_LINES || m.bytes > MAX_BYTES)) m.bytes -= m.lines.shift().text.length;
  }

  // Take one sdk:event envelope. → { turnEnd?: { ok, text }, state?: string } of what it was.
  function feed(sessId, env) {
    const m = get(sessId);
    const res = {};
    for (const l of linesOf(env, m.state)) {
      if (l.kind === 'state') { m.state = l.state; res.state = l.state; }
      if (l.kind === 'turn-end') res.turnEnd = { ok: l.ok, text: l.result || '' };
      m.lines.push({ at: Number(env.ts) || now(), kind: l.kind, text: l.text });
      m.bytes += l.text.length;
      m.seq++;
    }
    trim(m);
    return res;
  }

  // A state seen outside an event (the session's own state, at attach).
  function note(sessId, text, kind = 'note') {
    const m = get(sessId);
    m.lines.push({ at: now(), kind, text: clip(text, 300) });
    m.bytes += m.lines[m.lines.length - 1].text.length;
    m.seq++;
    trim(m);
  }

  function lines(sessId, n = 20) {
    const m = members.get(sessId);
    if (!m) return [];
    trim(m);
    return m.lines.slice(-n).map(l => l.text);
  }

  // The same lines with their time: [{ at (epoch ms), text }].
  function linesAt(sessId, n = 20) {
    const m = members.get(sessId);
    if (!m) return [];
    trim(m);
    return m.lines.slice(-n).map(l => ({ at: l.at, text: l.text }));
  }

  // The last tool or assistant line: what a member "is doing", when its TODO names nothing.
  function doing(sessId) {
    const m = members.get(sessId);
    if (!m) return '';
    for (let i = m.lines.length - 1; i >= 0; i--) if (m.lines[i].kind === 'tool' || m.lines[i].kind === 'assistant') return m.lines[i].text;
    return '';
  }

  // Changes with every line added: the heartbeat's "did anything happen".
  const seq = (sessId) => members.get(sessId)?.seq || 0;
  const drop = (sessId) => { members.delete(sessId); };
  const clear = () => { members.clear(); };

  return { feed, note, lines, linesAt, doing, seq, drop, clear, MAX_LINES, MAX_BYTES, MAX_AGE_MS };
}

module.exports = { createWindow, linesOf, MAX_LINES, MAX_BYTES, MAX_AGE_MS };
