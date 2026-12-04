// Licence blocks of generated media — the terms an output is under, as data
// the adapters hand out (describe(model).licence) and every result carries
// (`licence`). Shared by the music adapters; a later generator (video …)
// names its block here too. Shape:
//   { licence, commercialUse: true | false | 'unknown', attributionRequired,
//     termsUrl, watermark: 'synthid' | null }
// `commercialUse: true` only where the vendor's terms grant it explicitly.

const LICENCES = {
  // MusicGen weights (facebook/musicgen-*) are released under CC BY-NC 4.0.
  'musicgen': {
    licence: 'CC-BY-NC-4.0',
    commercialUse: false,
    attributionRequired: true,
    termsUrl: 'https://creativecommons.org/licenses/by-nc/4.0/',
    watermark: null,
  },
  // Gemini API Additional Terms: Google claims no ownership of generated
  // content, but grants no explicit commercial-use right; output carries SynthID.
  'google-genai': {
    licence: 'Google Gemini API terms',
    commercialUse: 'unknown',
    attributionRequired: false,
    termsUrl: 'https://aistudio.google.com/docs/terms',
    watermark: 'synthid',
  },
};

function licence(id) {
  const l = LICENCES[id];
  if (!l) throw new Error(`unknown licence "${id}"`);
  return { ...l };
}

module.exports = { LICENCES, licence };
