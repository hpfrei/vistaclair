// Transient network failures of an outbound HTTP call: which ones are safe to
// repeat, and the backoff. One implementation for the vendor calls of
// ai-video.js and the Bot API calls of telegram.js (docs/video.md "Network
// drops", docs/telegram-control.md "Outbound retries").
//
// A fetch that throws either never reached the server (DNS, refused, connect
// timeout, no route: `not-sent`) or may have (a reset or timeout after the
// request went out: `ambiguous`). A `not-sent` failure is always safe to
// repeat. An `ambiguous` one is repeated only for an idempotent request (a GET,
// an edit): repeating a create could make the vendor generate — and bill —
// twice, or Telegram post a message twice.

const NOT_SENT = new Set([
  'ENOTFOUND', 'EAI_AGAIN', 'EAI_NONAME', 'ECONNREFUSED', 'ENETUNREACH', 'EHOSTUNREACH',
  'ENETDOWN', 'EHOSTDOWN', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_CONNECT',
]);
const AMBIGUOUS = new Set([
  'ECONNRESET', 'EPIPE', 'ETIMEDOUT', 'ECONNABORTED', 'UND_ERR_SOCKET', 'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT', 'UND_ERR_CLOSED', 'UND_ERR_ABORTED',
]);

function codeOf(err) {
  let e = err;
  for (let i = 0; e && i < 4; i++) {
    if (e.code && (NOT_SENT.has(e.code) || AMBIGUOUS.has(e.code))) return e.code;
    // AggregateError (happy eyeballs): every attempt failed to connect.
    if (Array.isArray(e.errors) && e.errors.length && e.errors.every((x) => x && NOT_SENT.has(x.code))) return e.errors[0].code;
    e = e.cause;
  }
  return null;
}

// err (what fetch threw) → 'not-sent' | 'ambiguous' | null (not a network failure:
// an abort by the caller, a bug).
function classify(err) {
  if (!err) return null;
  if (err.name === 'AbortError') return null;
  const code = codeOf(err);
  if (code && NOT_SENT.has(code)) return 'not-sent';
  if (code && AMBIGUOUS.has(code)) return 'ambiguous';
  if (err.name === 'TimeoutError') return 'ambiguous';
  // undici's bare "fetch failed" without a known cause, "socket hang up", "other side closed".
  if (/fetch failed|socket hang up|other side closed|network/i.test(String(err.message || ''))) return 'ambiguous';
  return null;
}

// An HTTP status the server answered without doing the work: rate limit or a
// gateway / overload that asks to come back.
const RETRY_STATUS = new Set([408, 429, 502, 503, 504]);
const retryableStatus = (status) => RETRY_STATUS.has(Number(status));

// May this failure be repeated? `idempotent`: the request does the same thing twice.
function canRetry(err, { idempotent = false } = {}) {
  const kind = classify(err);
  return kind === 'not-sent' || (kind === 'ambiguous' && idempotent);
}

// Delay before attempt n (1-based retry count): 1 s, 2 s, 4 s … capped, ±20 %.
function backoffMs(n, { baseMs = 1000, maxMs = 30000, jitter = true } = {}) {
  const d = Math.min(maxMs, baseMs * 2 ** Math.max(0, n - 1));
  return jitter ? Math.round(d * (0.8 + Math.random() * 0.4)) : d;
}

// Sleep that a signal ends early (rejects with the signal's reason).
function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) return reject(signal.reason || new Error('aborted'));
    const t = setTimeout(() => { if (signal) signal.removeEventListener('abort', onAbort); resolve(); }, ms);
    function onAbort() { clearTimeout(t); reject(signal.reason || new Error('aborted')); }
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

module.exports = { classify, codeOf, canRetry, retryableStatus, backoffMs, sleep, NOT_SENT, AMBIGUOUS };
