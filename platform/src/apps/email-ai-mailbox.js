// AI-managed mailbox — the one policy that lets a reply go out without a human.
//
// The owner flags a mail account in Setup (`aiManaged` in the account's engine
// settings). For mail arriving there, triage drafts a reply through the one
// drafting path and stages `email.send` as usual; the kind's `policy` hook
// (this module's `policy`) is what governance asks whether that one proposal
// may run at auto+notify instead of waiting for approval. Everything that
// decides it lives here: the mode and allowlist, the loop guards on the parent
// mail, the daily caps and the Message-ID dedupe. A miss is never an error —
// the proposal is staged as a normal card.
//
// Only autonomous sends are marked (`aiMarking` on the executed payload): the
// footer is rendered by email-compose, the From display name and the
// `Auto-Submitted` / `X-AI-Generated` headers by email-engine.send. A card the
// owner approves is a human-reviewed send and stays unmarked.
const fs = require('fs');
const path = require('path');

const MODES = ['off', 'allowlist', 'open'];
const DEFAULT_FOOTER = 'This reply was written and sent by an AI assistant without human review. If something is wrong, reply to this mail; a person reads this mailbox.';
const DEFAULT_CAP_MAILBOX = 50;
const DEFAULT_CAP_CORRESPONDENT = 3;
const DAY_MS = 24 * 3600e3;
const LEDGER_KEEP_MS = 30 * DAY_MS; // Message-ID dedupe horizon
const LABEL_MAX = 120;
const FOOTER_MAX = 1000;
const ALLOWLIST_MAX = 500;

let appsDir = null;
function init(dir) { appsDir = dir; }

function engine() { return require('./email-engine'); }

function addressOf(v) {
  const m = String(v || '').match(/<([^>]+)>/);
  return (m ? m[1] : String(v || '')).trim().toLowerCase();
}

function defaultLabel(account) {
  const local = String(account || '').split('@')[0] || 'Mailbox';
  return `${local} (AI assistant)`;
}

// One allowlist entry: a full address, or `@domain` (subdomains do not match).
const ADDR_RE = /^[^\s@<>,;"]+@[^\s@<>,;"]+\.[^\s@<>,;"]+$/;
const DOMAIN_RE = /^@[^\s@<>,;"]+\.[^\s@<>,;"]+$/;
function normalizeEntry(e) {
  const v = String(e || '').trim().toLowerCase();
  if (!v) return null;
  if (ADDR_RE.test(v) || DOMAIN_RE.test(v)) return v;
  throw new Error(`allowlist entry "${String(e).slice(0, 80)}" is neither an address nor @domain`);
}

function capInt(v, def, name) {
  if (v == null || v === '') return def;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1 || n > 1000) throw new Error(`${name} must be a whole number from 1 to 1000`);
  return n;
}

// Validate and fill defaults. Throws on input the owner must fix; the stored
// shape is always complete.
function normalize(input, account) {
  const i = input || {};
  const mode = i.mode == null ? 'off' : String(i.mode);
  if (!MODES.includes(mode)) throw new Error(`mode must be one of ${MODES.join(', ')}`);
  const list = Array.isArray(i.allowlist) ? i.allowlist : String(i.allowlist || '').split(/[\s,;]+/);
  const allowlist = [...new Set(list.map(normalizeEntry).filter(Boolean))];
  if (allowlist.length > ALLOWLIST_MAX) throw new Error(`allowlist holds at most ${ALLOWLIST_MAX} entries`);
  const label = i.label == null ? defaultLabel(account) : String(i.label).trim();
  const footer = i.footer == null ? DEFAULT_FOOTER : String(i.footer).trim();
  if (/[\r\n]/.test(label)) throw new Error('label must be one line');
  if (label.length > LABEL_MAX) throw new Error(`label is at most ${LABEL_MAX} characters`);
  if (footer.length > FOOTER_MAX) throw new Error(`footer is at most ${FOOTER_MAX} characters`);
  if (mode !== 'off') {
    if (!label) throw new Error('label may not be empty while the mailbox is AI-managed');
    if (!footer) throw new Error('footer may not be empty while the mailbox is AI-managed');
  }
  return {
    mode,
    allowlist,
    label: label || defaultLabel(account),
    footer: footer || DEFAULT_FOOTER,
    capMailbox: capInt(i.capMailbox, DEFAULT_CAP_MAILBOX, 'mailbox cap'),
    capCorrespondent: capInt(i.capCorrespondent, DEFAULT_CAP_CORRESPONDENT, 'correspondent cap'),
  };
}

// The stored config, never throwing: a corrupt entry reads as off.
function config(account) {
  try {
    return normalize(engine().accountSettings(account)?.aiManaged || {}, account);
  } catch {
    return normalize({}, account);
  }
}

function setConfig(account, input) {
  const cfg = normalize(input, account);
  engine().setAccountSettings(account, { aiManaged: cfg });
  return cfg;
}

function matchesAllowlist(address, allowlist) {
  const a = addressOf(address);
  if (!a || !a.includes('@')) return false;
  const domain = `@${a.split('@').pop()}`;
  return (allowlist || []).some((e) => e === a || e === domain);
}

// --- loop and abuse guards ---------------------------------------------------

function headerValue(headers, name) {
  const h = (Array.isArray(headers) ? headers : [])
    .find((x) => String(x?.name || x?.key || '').toLowerCase() === name);
  return h ? String(h.value ?? '').trim() : null;
}

const AUTOMATED_LOCAL_RE = /(^|[-_.+])(no[-_.]?reply|do[-_.]?not[-_.]?reply)([-_.+]|$)|^(mailer-daemon|postmaster)$/i;

// Why this parent mail must never get an autonomous reply, or null.
function guardReason(parent, account) {
  const from = addressOf(parent?.from);
  if (!from || !from.includes('@')) return 'no sender address';
  let own = new Set();
  try { own = new Set(engine().knownAccounts().map((a) => String(a || '').trim().toLowerCase())); } catch {}
  own.add(String(account || '').toLowerCase());
  if (own.has(from)) return 'sender is one of the owner\'s own addresses';
  if (AUTOMATED_LOCAL_RE.test(from.split('@')[0])) return 'automated sender address';
  const auto = headerValue(parent?.headers, 'auto-submitted');
  if (auto != null && auto.split(';')[0].trim().toLowerCase() !== 'no') return `Auto-Submitted: ${auto.slice(0, 40)}`;
  const prec = headerValue(parent?.headers, 'precedence');
  if (prec != null && /^(bulk|list|junk)$/i.test(prec)) return `Precedence: ${prec.slice(0, 20)}`;
  if (headerValue(parent?.headers, 'list-id') != null) return 'mailing list (List-Id)';
  return null;
}

// --- the send ledger: caps and Message-ID dedupe ------------------------------

function ledgerPath() {
  return path.join(appsDir || require('./app-manager').APPS_DIR, '.email-ai-mailbox.json');
}

function loadLedger() {
  try {
    const d = JSON.parse(fs.readFileSync(ledgerPath(), 'utf8'));
    return Array.isArray(d?.sends) ? d : { sends: [] };
  } catch { return { sends: [] }; }
}

function saveLedger(d) {
  const now = Date.now();
  d.sends = d.sends.filter((s) => now - (s.at || 0) < LEDGER_KEEP_MS);
  const tmp = `${ledgerPath()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(d, null, 2));
  fs.renameSync(tmp, ledgerPath());
}

function msgKey(v) { return String(v || '').trim().replace(/^<|>$/g, '').toLowerCase(); }

// Rolling 24 h windows. A reservation counts like a send, so two runs racing
// cannot both fit under the cap.
function usage(account, to, now = Date.now()) {
  const recent = loadLedger().sends.filter((s) => s.account === account && now - s.at < DAY_MS);
  return {
    mailbox: recent.length,
    correspondent: recent.filter((s) => s.to === addressOf(to)).length,
  };
}

function alreadyAnswered(account, messageId) {
  const k = msgKey(messageId);
  return !!k && loadLedger().sends.some((s) => s.account === account && s.messageId === k);
}

// Eligibility of a parent mail for autonomous handling, before any draft:
// mode on, guards, caps and dedupe. The allowlist is NOT checked here — a mail
// outside it is still drafted, and its reply stays a card.
function eligible(parent) {
  const account = parent?.account;
  const cfg = config(account);
  if (cfg.mode === 'off') return { ok: false, reason: 'not AI-managed', cfg };
  const guard = guardReason(parent, account);
  if (guard) return { ok: false, reason: guard, cfg };
  if (alreadyAnswered(account, parent?.messageId)) return { ok: false, reason: 'already answered autonomously (Message-ID)', cfg };
  const u = usage(account, parent?.from);
  if (u.mailbox >= cfg.capMailbox) return { ok: false, reason: `mailbox cap (${cfg.capMailbox}/day) reached`, cfg };
  if (u.correspondent >= cfg.capCorrespondent) return { ok: false, reason: `correspondent cap (${cfg.capCorrespondent}/day) reached`, cfg };
  return { ok: true, reason: null, cfg };
}

// The full decision for one frozen email.send payload. `meta.parent` is the
// mail being answered, passed in-process by triage; an app-staged or chat
// proposal never qualifies. Returns { ok, reason, cfg }.
function evaluate(payload, meta = {}) {
  const p = payload || {};
  const parent = meta.parent;
  if (meta.app || meta.origin !== 'triage' || !parent) return { ok: false, reason: 'not a triage reply' };
  if (p.account !== parent.account) return { ok: false, reason: 'account differs from the parent mail' };
  const el = eligible(parent);
  if (!el.ok) return el;
  // Only an in-thread reply to the original sender: every addressing field
  // must be exactly what code derives from the parent. No CC/BCC, no
  // attachments, no second recipient.
  const want = require('./email-compose').replyHeaders(parent, { account: parent.account });
  if (!p.replyText) return { ok: false, reason: 'not a composed reply', cfg: el.cfg };
  if (p.cc || p.bcc) return { ok: false, reason: 'CC/BCC present', cfg: el.cfg };
  if (Array.isArray(p.attachments) && p.attachments.length) return { ok: false, reason: 'attachments present', cfg: el.cfg };
  if (p.to !== want.to || /[,;]/.test(addressOf(p.to))) return { ok: false, reason: 'recipient is not the original sender', cfg: el.cfg };
  if ((p.inReplyTo || undefined) !== want.inReplyTo || !want.inReplyTo) return { ok: false, reason: 'not in-thread', cfg: el.cfg };
  if (p.subject !== want.subject) return { ok: false, reason: 'subject is not the derived reply subject', cfg: el.cfg };
  if (el.cfg.mode === 'allowlist' && !matchesAllowlist(p.to, el.cfg.allowlist)) {
    return { ok: false, reason: 'recipient not on the allowlist', cfg: el.cfg };
  }
  return { ok: true, reason: null, cfg: el.cfg };
}

// The `policy` hook of the email.send kind (docs/governance.md). Returns null
// (stage normally) or a grant: the level, the ledger `via`, the MARKED payload
// that will run, and commit/settle callbacks governance calls around the
// executor. Called twice by governance — once to decide, once immediately
// before executing — so switching the mailbox off stops a send in flight.
function policy(payload, meta = {}) {
  const r = evaluate(payload, meta);
  if (!r.ok) return null;
  const account = payload.account;
  const to = addressOf(payload.to);
  const messageId = msgKey(payload.inReplyTo);
  let id = null;
  return {
    level: 'auto+notify',
    via: `mailbox policy ${account}`,
    payload: { ...payload, aiMarking: { label: r.cfg.label, footer: r.cfg.footer } },
    // Synchronous, right before the executor: the reservation counts against
    // the caps and the dedupe at once.
    commit() {
      const d = loadLedger();
      id = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
      d.sends.push({ id, account, to, messageId, at: Date.now(), state: 'reserved' });
      saveLedger(d);
    },
    settle(ok) {
      const d = loadLedger();
      if (ok) { const s = d.sends.find((x) => x.id === id); if (s) s.state = 'sent'; } else d.sends = d.sends.filter((x) => x.id !== id);
      saveLedger(d);
    },
  };
}

// The marking fields a payload may carry. Validated wherever a send is
// validated: the label lands in a header, the footer must say something.
function validateMarking(m) {
  if (m == null) return;
  if (typeof m !== 'object') throw new Error('aiMarking must be an object');
  const label = String(m.label || '');
  if (!label.trim() || /[\r\n]/.test(label) || label.length > LABEL_MAX) throw new Error('aiMarking.label must be one non-empty line');
  if (!String(m.footer || '').trim() || String(m.footer).length > FOOTER_MAX) throw new Error('aiMarking.footer may not be empty');
}

// The headers an autonomous send carries (RFC 3834 + a plain marker).
const MARK_HEADERS = Object.freeze({ 'Auto-Submitted': 'auto-replied', 'X-AI-Generated': 'yes' });

module.exports = {
  init, MODES, DEFAULT_FOOTER, DEFAULT_CAP_MAILBOX, DEFAULT_CAP_CORRESPONDENT, MARK_HEADERS,
  defaultLabel, normalize, config, setConfig, matchesAllowlist, guardReason,
  usage, eligible, evaluate, policy, validateMarking,
};
