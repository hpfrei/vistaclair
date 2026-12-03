// The voice middleman's fast path (docs/voice-middleman.md): a plain "stop" or
// "pause the run", in English and German, is recognised in code: no model call.
// The whole utterance must be the phrase (a polite word around it is fine); a
// sentence that merely contains "stop" goes to the model like any other.

const STOP = [
  'stop', 'stopp', 'stop it', 'stop that', 'stop now', 'stop this', 'stop talking', 'stop working', 'stop everything',
  'halt', 'halt stop', 'abort', 'cancel', 'cancel that', 'cancel it', 'never mind', 'nevermind',
  'stopp das', 'stopp jetzt', 'stopp es', 'hör auf', 'hoer auf', 'hör damit auf', 'abbrechen', 'brich ab', 'brich das ab', 'halt an', 'halt an jetzt',
];
const PAUSE = [
  'pause the run', 'pause run', 'pause the whole run', 'pause the entire run', 'pause everything', 'pause all', 'pause the workers',
  'pause the orchestrator run', 'pause this run', 'run pause',
  'pausiere den run', 'pausiere den lauf', 'pausiere run', 'run pausieren', 'den run pausieren', 'lauf pausieren', 'den lauf pausieren',
  'alles pausieren', 'pausiere alles', 'pausiere die arbeit',
];
const FILLER = new Set(['please', 'now', 'ok', 'okay', 'hey', 'bitte', 'mal', 'sofort', 'jetzt', 'und', 'and', 'just', 'um', 'uh', 'äh', 'also']);

function normalize(text) {
  return String(text ?? '').toLowerCase()
    .replace(/[.,!?;:"'“”„‚’`´()[\]{}…–—-]+/g, ' ')
    .replace(/\s+/g, ' ').trim();
}

// 'stop' | 'pause' | null. A leading / trailing filler word ("stop please") is dropped.
function fastPath(text) {
  let words = normalize(text).split(' ').filter(Boolean);
  if (!words.length || words.length > 8) return null;
  // Strip filler at the edges, but never the whole phrase ("now" alone is not a command).
  while (words.length > 1 && FILLER.has(words[0])) words = words.slice(1);
  while (words.length > 1 && FILLER.has(words[words.length - 1])) words = words.slice(0, -1);
  const phrase = words.join(' ');
  if (STOP.includes(phrase)) return 'stop';
  if (PAUSE.includes(phrase)) return 'pause';
  return null;
}

module.exports = { fastPath, normalize, STOP, PAUSE };
