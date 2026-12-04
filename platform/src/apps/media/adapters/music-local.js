// ai.music.generate → local MusicGen (music-ml.js, the Setup → Extras
// "Local music generation" install). No key, no vendor call: generation runs
// in the platform-wide MusicGen queue (concurrency 1, minutes on CPU) and
// writes a WAV (32 kHz mono, at most 30 s). The catalog ids are
// musicgen-small / musicgen-medium; `small` / `medium` (what callers passed
// before the catalog) and the Hugging Face ids are aliases.
const { licence } = require('../licences');

const SMALL = 'musicgen-small';
const MEDIUM = 'musicgen-medium';
const ALIASES = { small: SMALL, medium: MEDIUM, 'facebook/musicgen-small': SMALL, 'facebook/musicgen-medium': MEDIUM };
// The size music-ml.generate takes.
const SIZE = { [SMALL]: 'small', [MEDIUM]: 'medium' };

module.exports = {
  method: 'ai.music.generate',
  provider: 'local',
  label: 'Local MusicGen',
  keyProvider: null, // no key: usable when the extra is installed
  keyWhere: 'Setup → Extras',
  local: true,
  defaultModel: SMALL,
  seedModels: [SMALL, MEDIUM],
  classify: (id) => id === SMALL || id === MEDIUM,
  ALIASES, SIZE,
  canonical: (id) => ALIASES[id] || id,

  // null when usable, else the reason ('not-installed').
  unavailable() {
    try { return require('../../music-ml').installed() ? null : 'not-installed'; } catch { return 'not-installed'; }
  },

  describe() {
    return {
      params: ['duration', 'seed', 'continueFrom', 'format', 'bpm', 'key', 'instrumental'],
      formats: ['wav'],
      defaultFormat: 'wav',
      maxDurationSeconds: 30,
      sampleRate: 32000,
      channels: 1,
      instrumentalControl: 'always',
      lyrics: false,
      seed: true,
      negativePrompt: false,
      continueFrom: true,
      licence: licence('musicgen'),
    };
  },
  licence: () => licence('musicgen'),

  // bpm / key become prompt hints; nothing else changes the prompt.
  prompt(g) {
    const hints = [];
    if (g.bpm != null) hints.push(`${g.bpm} BPM`);
    if (g.key) hints.push(`in ${g.key}`);
    return hints.length ? `${String(g.prompt)}, ${hints.join(', ')}` : String(g.prompt);
  },

  listModels: null,
};
