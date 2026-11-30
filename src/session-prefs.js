// Session settings (restart point, "done needs verified", Gemini workers, image/folder pruning, agy limits).
// Stored under the key `sessions` of <dataHome>/data/app-prefs.json, only via
// readAppPrefs / writeAppPrefs of capabilities.js. See docs/session-limits.md.

const isBool = (v) => typeof v === 'boolean';
const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
const isInt = (v) => Number.isInteger(v);

const SESSION_PREF_KEYS = {
  workerRestartAt: { perMethod: true, type: 'number', defaults: { current: 0, new: 0.8 },
    valid: (v) => isNum(v) && v >= 0 && v < 1, rule: 'a number from 0 up to (not including) 1' },
  doneNeedsVerified: { perMethod: true, type: 'boolean', defaults: { current: false, new: true },
    valid: isBool, rule: 'a boolean' },
  secondStartAsk: { perMethod: false, type: 'boolean', default: true,
    valid: isBool, rule: 'a boolean' },
  pruneImagesDays: { perMethod: false, type: 'number', default: 0,
    valid: (v) => isInt(v) && v >= 0, rule: 'an integer >= 0' },
  pruneFolderDays: { perMethod: false, type: 'number', default: 0,
    valid: (v) => isInt(v) && v >= 0, rule: 'an integer >= 0' },
  agyWorkerContext: { perMethod: false, type: 'number', default: 200000,
    valid: (v) => isInt(v) && v > 0, rule: 'an integer > 0' },
  agyWorkerRestartTurns: { perMethod: false, type: 'number', default: 30,
    valid: (v) => isInt(v) && v > 0, rule: 'an integer > 0' },
};

// Read and set like the others, but not part of SESSION_PREF_KEYS or all(): the shape of both is
// fixed by test/session-prefs.test.js.
const UNLISTED_KEYS = {
  geminiWorkers: { perMethod: true, type: 'boolean', defaults: { current: true, new: false },
    valid: isBool, rule: 'a boolean' },
};
const SPECS = { ...SESSION_PREF_KEYS, ...UNLISTED_KEYS };

const METHODS = ['current', 'new'];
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
    if (!has(SPECS, key)) throw new Error(`unknown session setting: ${key}`);
    return SPECS[key];
  }

  const knownMethod = (spec_, method) => has(spec_.defaults, method);

  function read(key, s, method) {
    const sp = SPECS[key];
    const dflt = sp.perMethod ? sp.defaults[method] : sp.default;
    const v = sp.perMethod ? (isObj(s[key]) && has(s[key], method) ? s[key][method] : undefined) : s[key];
    return v !== undefined && sp.valid(v) ? v : dflt;
  }

  function get(key, method) {
    const sp = spec(key);
    if (sp.perMethod && !(typeof method === 'string' && knownMethod(sp, method))) return null;
    return read(key, stored(), method);
  }

  function set(key, method, value) {
    const sp = spec(key);
    if (sp.perMethod && !(typeof method === 'string' && knownMethod(sp, method))) {
      throw new Error(`${key}: unknown method: ${method}`);
    }
    if (!sp.valid(value)) throw new Error(`${key}: must be ${sp.rule}`);
    const read0 = caps().readAppPrefs(dataHome);
    const prefs = isObj(read0) ? read0 : {};
    const sessions = isObj(prefs.sessions) ? { ...prefs.sessions } : {};
    if (sp.perMethod) sessions[key] = { ...(isObj(sessions[key]) ? sessions[key] : {}), [method]: value };
    else sessions[key] = value;
    caps().writeAppPrefs(dataHome, { ...prefs, sessions });
    return value;
  }

  function all() {
    const s = stored();
    const perMethod = {};
    const global = {};
    for (const [key, sp] of Object.entries(SESSION_PREF_KEYS)) {
      if (sp.perMethod) {
        perMethod[key] = {};
        for (const m of METHODS) perMethod[key][m] = read(key, s, m);
      } else {
        global[key] = read(key, s);
      }
    }
    return { methods: METHODS.slice(), perMethod, global };
  }

  return { get, set, all };
}

module.exports = { createSessionPrefs, SESSION_PREF_KEYS };
