// The middleman's questions to the session (docs/voice-middleman.md "Questions"):
// for what the live output and the TODO / NOTES do not show, the middleman may
// ask the attached session (a simple session, or a run's orchestrator) one
// question and digest the answer itself. It never reads a transcript.
//
// Rules the code enforces (test/voice-middleman-ask.test.js):
//   - the question is wrapped by code and marked as a question only (WRAPPER);
//   - it is sent queued, never cutting in: submit(text, { priority: 'next', from })
//     of a simple session, the run's deliver for an orchestrator; never to a worker;
//   - only an assistant text of that session beginning with "Voice:" after the
//     question counts as the answer; it becomes an `orch-answer` trigger that may
//     only say (isAllowed in middleman.js); any other text is ordinary live output;
//   - an answer after off, after a stop or for an older gen is dropped; no answer
//     within 5 minutes AND two turn ends closes the ledger entry, nothing is spoken;
//   - an own-initiative question: only after 3 unchanged heartbeat checks, at least
//     `voiceQuestionGapMin` minutes after the last one, from the fixed templates,
//     never while a question to the owner is pending, never without a voice client.

const FROM = 'voice middleman';
const WRAPPER_HEAD = 'question from the voice middleman: answer briefly and begin the answer with "Voice:", change nothing, start nothing, then carry on.';
const wrap = (question) => `${WRAPPER_HEAD}\n${question}`;

const TEMPLATES = Object.freeze({
  status: 'What is the status?',
  blocks: 'What blocks you right now?',
  next: 'What is next?',
});
const TEMPLATE_ORDER = ['status', 'blocks', 'next'];

const UNCHANGED_NEEDED = 3;           // unchanged heartbeat checks in a row before an own-initiative question
const ANSWER_WAIT_MS = 5 * 60 * 1000; // ... and TURNS_NEEDED turn ends: a question closes when both have passed
const TURNS_NEEDED = 2;
const ANSWER_MAX = 1500;

const oneLine = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
const clip = (s, n) => { const t = oneLine(s); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };

// "Voice:" at the start; leading whitespace, markdown emphasis (** __ ` > #) and letter case tolerated.
const MARK = /^[\s*_~`>#-]*voice[\s*_~`]*:[\s*_~`]*/i;

// The answer text of an assistant text that begins with the marker, else null.
function answerOf(text) {
  const s = String(text ?? '');
  const m = MARK.exec(s);
  if (!m) return null;
  return oneLine(s.slice(m[0].length)).slice(0, ANSWER_MAX) || null;
}

const blocksOf = (msg) => {
  const c = msg?.message?.content;
  if (typeof c === 'string') return [{ type: 'text', text: c }];
  return Array.isArray(c) ? c : [];
};

// One sdk:event envelope → { assistantText } | { turnEnd: true } | null. A subagent's own work is not the session's.
function eventOf(msg) {
  const m = msg?.ev?.sdk;
  if (!m || m.parent_tool_use_id) return null;
  if (m.type === 'assistant') {
    const text = blocksOf(m).filter(b => b?.type === 'text').map(b => b.text).join('\n');
    return text.trim() ? { assistantText: text } : null;
  }
  if (m.type === 'result') return { turnEnd: true };
  return null;
}

// deps: { now, gapMin(), sessions() → iterable of A, sessionOf(sessId), orchestration, liveClient(A),
//         addLane, addLedger, closeLedger, enqueue, scheduleState, log }
function createAskOrch(deps) {
  const { now, gapMin, sessions, sessionOf, orchestration, liveClient, addLane, addLedger, closeLedger, enqueue, scheduleState, log = () => {} } = deps;
  let seq = 0;

  const open = (A) => (A.orchQs || (A.orchQs = []));

  // Hand the wrapped question to the session, queued. → true when it went out.
  function dispatch(A, body) {
    const session = sessionOf(A.sessId);
    if (!session) return { ok: false, why: 'the session is not running' };
    const settings = session.getSettings?.() || {};
    if (settings.orchestration?.role === 'worker') return { ok: false, why: 'never to a worker' };
    try {
      if (A.runId && settings.orchestration?.role === 'orchestrator' && typeof orchestration?.deliver === 'function') {
        orchestration.deliver(session, settings.name || 'orchestrator', body, FROM);
      } else {
        const r = session.submit(body, { priority: 'next', from: FROM });
        if (r?.catch) r.catch((e) => log(`ask-orch submit: ${e.message}`));
      }
    } catch (e) { return { ok: false, why: e.message }; }
    return { ok: true };
  }

  // Ask. `own`: an own-initiative question (its template key in `key`).
  function ask(A, question, { own = false, key = null } = {}) {
    const text = clip(question, 600);
    if (!A.on || !text) return false;
    const sent = dispatch(A, wrap(text));
    if (!sent.ok) { addLane(A, 'dropped', `question not sent (${clip(sent.why, 120)}): ${clip(text, 120)}`); return false; }
    const q = { id: `q${++seq}`, text, own, key, at: now(), gen: A.gen, epoch: A.epoch, turnEnds: 0, ledgerId: null };
    q.ledgerId = addLedger(A, 'ask-orch', text);
    open(A).push(q);
    addLane(A, 'asked', `middleman asks: ${text}`, { ref: q.id });
    return true;
  }

  // The owner-triggered question (an `ask_orch` action out of an utterance): free wording, no gap.
  function run(A, item, action) {
    return ask(A, action.text);
  }

  // The own-initiative question: called by the heartbeat on an unchanged check.
  function maybeAskOwn(A, t = now()) {
    if (!A.on || !liveClient(A)) return false;
    if (A.unchanged < UNCHANGED_NEEDED) return false;
    if (A.pendingAsks.size || A.clarify) return false;          // a question to the owner is pending
    if (open(A).length) return false;                            // one at a time
    const gap = Math.max(1, Number(gapMin()) || 5) * 60 * 1000;
    if (A.lastOwnAskAt && t - A.lastOwnAskAt < gap) return false;
    const key = TEMPLATE_ORDER[(A.ownAskN || 0) % TEMPLATE_ORDER.length];
    if (!ask(A, TEMPLATES[key], { own: true, key })) return false;
    A.ownAskN = (A.ownAskN || 0) + 1;
    A.lastOwnAskAt = t;
    A.unchanged = 0;
    return true;
  }

  function finish(A, q, how, text) {
    const list = open(A);
    const i = list.indexOf(q);
    if (i >= 0) list.splice(i, 1);
    closeLedger(A, e => e.id === q.ledgerId);
    if (how === 'dropped') addLane(A, 'dropped', `answer to “${clip(q.text, 60)}” dropped: ${clip(text, 120)}`, { ref: q.id });
    else if (how === 'no-answer') addLane(A, 'note', `no answer to: ${clip(q.text, 120)}`, { ref: q.id });
    scheduleState();
  }

  // Every sdk:event of an attached session, on or off. → true when it was taken as an answer.
  function onEvent(msg) {
    const ev = eventOf(msg);
    if (!ev) return false;
    let taken = false;
    for (const A of sessions()) {
      const list = open(A);
      if (!list.length || A.sessId !== msg.sessId) continue;
      if (ev.turnEnd) { for (const q of list) q.turnEnds++; continue; }
      const answer = answerOf(ev.assistantText);
      if (!answer) continue;                       // ordinary live output
      const q = list[0];
      taken = true;
      if (!A.on || q.epoch !== A.epoch || q.gen !== A.gen) { finish(A, q, 'dropped', answer); continue; }
      finish(A, q, 'answered', answer);
      addLane(A, 'note', `the session answered: ${clip(answer, 200)}`, { ref: q.id });
      enqueue(A, { kind: 'orch-answer', owner: false, text: answer, ref: q.id });
    }
    return taken;
  }

  // Once a second with the heartbeat: no answer in time closes silently.
  function sweep(t = now()) {
    for (const A of sessions()) {
      for (const q of [...open(A)]) if (t - q.at >= ANSWER_WAIT_MS && q.turnEnds >= TURNS_NEEDED) finish(A, q, 'no-answer');
    }
  }

  // An answer text of the live feed, for the turn-end trigger: not summarised twice.
  const isAnswerText = (text) => answerOf(text) != null;

  return { ask, run, maybeAskOwn, onEvent, sweep, isAnswerText };
}

module.exports = { createAskOrch, wrap, answerOf, eventOf, WRAPPER_HEAD, TEMPLATES, TEMPLATE_ORDER, FROM, UNCHANGED_NEEDED, ANSWER_WAIT_MS, TURNS_NEEDED };
