// Session settings (restart point, orchestrator refresh level, context cap, depth guard, API timeout, effort, "done needs verified", Gemini workers, the second start, image/folder pruning,
// agy limits, the Inspector's speech log keep time). Stored under the key `sessions` of <dataHome>/data/app-prefs.json, only via
// readAppPrefs / writeAppPrefs of capabilities.js. See docs/session-limits.md.

const isBool = (v) => typeof v === 'boolean';
const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
const isInt = (v) => Number.isInteger(v);
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];

// `under`: the value is stored one level down, as sessions.<key>.<under> (where the owner's saved value of these
// keys is); the other members of that object are kept as they are.
const SESSION_PREF_KEYS = {
  workerRestartAt: { type: 'number', default: 0, under: 'current',
    valid: (v) => isNum(v) && v >= 0 && v < 1, rule: 'a number from 0 up to (not including) 1' },
  doneNeedsVerified: { type: 'boolean', default: false, under: 'current',
    valid: isBool, rule: 'a boolean' },
  geminiWorkers: { type: 'boolean', default: true, under: 'current',
    valid: isBool, rule: 'a boolean' },
  secondStartAsk: { type: 'boolean', default: true,
    valid: isBool, rule: 'a boolean' },
  pruneImagesDays: { type: 'number', default: 0,
    valid: (v) => isInt(v) && v >= 0, rule: 'an integer >= 0' },
  pruneFolderDays: { type: 'number', default: 0,
    valid: (v) => isInt(v) && v >= 0, rule: 'an integer >= 0' },
  agyWorkerContext: { type: 'number', default: 200000,
    valid: (v) => isInt(v) && v > 0, rule: 'an integer > 0' },
  agyWorkerRestartTurns: { type: 'number', default: 30,
    valid: (v) => isInt(v) && v > 0, rule: 'an integer > 0' },
  // The orchestrator's automatic refresh, in % of its compaction threshold (idle; during a turn 10 points more, at most 95).
  // Always below the compaction at 100: a value of 91 or more is refused, so the refresh always comes first.
  orchRefreshAt: { type: 'number', default: 80,
    valid: (v) => isInt(v) && v >= 50 && v <= 90, rule: 'an integer from 50 to 90 (percent of the compaction threshold)' },
  // The platform's own replacements for what the Claude Code user settings used to give a headless
  // session (src/session-isolation.js): Agent SDK panel sessions and app AI calls do not read ~/.claude/settings.json.
  contextWindowCap: { type: 'number', default: 0,
    valid: (v) => isInt(v) && (v === 0 || (v >= 100000 && v <= 1000000)), rule: '0 (no cap: the model\'s full window) or an integer from 100000 to 1000000' },
  depthGuard: { type: 'boolean', default: true,
    valid: isBool, rule: 'a boolean' },
  apiTimeoutMs: { type: 'number', default: 1800000,
    valid: (v) => isInt(v) && v >= 0, rule: 'an integer >= 0 (0 = the CLI\'s own timeout)' },
  sessionEffort: { type: 'text', default: '',
    valid: (v) => typeof v === 'string' && (v === '' || EFFORTS.includes(v)), rule: `empty (the model's own) or one of ${EFFORTS.join(', ')}` },
  // The voice middleman (src/voice/, docs/voice-middleman.md): seconds without feedback before its check-in, and the
  // minimum gap between its own questions to an orchestrator.
  voiceHeartbeatSec: { type: 'number', default: 60,
    valid: (v) => isInt(v) && (v === 0 || (v >= 15 && v <= 3600)), rule: '0 (off) or an integer from 15 to 3600 (seconds)' },
  voiceQuestionGapMin: { type: 'number', default: 5,
    valid: (v) => isInt(v) && v >= 1 && v <= 120, rule: 'an integer from 1 to 120 (minutes)' },
  // How long the Inspector keeps the log of speech (ai.tts) calls and their audio (src/inspector-tts.js, docs/inspector-tts.md).
  inspectorTtsKeepHours: { type: 'number', default: 24,
    valid: (v) => isInt(v) && v >= 0 && v <= 720, rule: '0 (log nothing, delete what exists) or an integer from 1 to 720 (hours)' },
};

const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);

function createSessionPrefs(dataHome) {
  const caps = () => require('./capabilities');

  function stored() {
    let prefs;
    try { prefs = caps().readAppPrefs(dataHome); } catch { return {}; }
    return isObj(prefs) && isObj(prefs.sessions) ? prefs.sessions : {};
  }

  function spec(key) {
    if (!has(SESSION_PREF_KEYS, key)) throw new Error(`unknown session setting: ${key}`);
    return SESSION_PREF_KEYS[key];
  }

  function read(key, s) {
    const sp = SESSION_PREF_KEYS[key];
    const v = sp.under ? (isObj(s[key]) && has(s[key], sp.under) ? s[key][sp.under] : undefined) : s[key];
    return v !== undefined && sp.valid(v) ? v : sp.default;
  }

  function get(key) {
    spec(key);
    return read(key, stored());
  }

  function set(key, value) {
    const sp = spec(key);
    if (!sp.valid(value)) throw new Error(`${key}: must be ${sp.rule}`);
    const read0 = caps().readAppPrefs(dataHome);
    const prefs = isObj(read0) ? read0 : {};
    const sessions = isObj(prefs.sessions) ? { ...prefs.sessions } : {};
    if (sp.under) sessions[key] = { ...(isObj(sessions[key]) ? sessions[key] : {}), [sp.under]: value };
    else sessions[key] = value;
    caps().writeAppPrefs(dataHome, { ...prefs, sessions });
    return value;
  }

  // Every setting's value, in the order of SESSION_PREF_KEYS.
  function all() {
    const s = stored();
    const settings = {};
    for (const key of Object.keys(SESSION_PREF_KEYS)) settings[key] = read(key, s);
    return { settings };
  }

  return { get, set, all };
}

module.exports = { createSessionPrefs, SESSION_PREF_KEYS };
