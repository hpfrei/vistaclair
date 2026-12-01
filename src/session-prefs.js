// Session settings (restart point, "done needs verified", Gemini workers, the second start, image/folder pruning,
// agy limits). Stored under the key `sessions` of <dataHome>/data/app-prefs.json, only via
// readAppPrefs / writeAppPrefs of capabilities.js. See docs/session-limits.md.

const isBool = (v) => typeof v === 'boolean';
const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
const isInt = (v) => Number.isInteger(v);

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
