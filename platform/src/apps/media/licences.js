// Licence blocks of generated media — the terms an output is under, as data
// the adapters hand out (describe(model).licence) and every result carries
// (`licence`). Shared by every media adapter (speech, image, sound effects,
// transcription, music, video) and the stock-media providers (pexels, pixabay). Shape:
//   { licence, commercialUse: true | false | 'unknown', attributionRequired,
//     termsUrl, watermark: 'synthid' | null }
// `commercialUse: true` only where the vendor's terms grant it explicitly.
// C2PA / provenance metadata a vendor may embed is not a watermark here: `watermark`
// stays null unless the vendor documents an imperceptible mark (SynthID).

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
  // OpenAI Terms of Use: "you own the Output" and OpenAI assigns its rights in it
  // (to the extent the law allows), but the terms contain no explicit commercial-use
  // grant, so 'unknown'. Speech output must not be passed off as human-made
  // (usage policy). No attribution; no documented watermark (C2PA only).
  'openai': {
    licence: 'OpenAI Terms of Use',
    commercialUse: 'unknown',
    attributionRequired: false,
    termsUrl: 'https://openai.com/policies/terms-of-use/',
    watermark: null,
  },
  // xAI Terms of Service: the terms page could not be checked for an explicit
  // commercial-use grant, so 'unknown'. No documented watermark.
  'xai': {
    licence: 'xAI Terms of Service',
    commercialUse: 'unknown',
    attributionRequired: false,
    termsUrl: 'https://x.ai/legal/terms-of-service',
    watermark: null,
  },
  // ElevenLabs Terms of Use: commercial use of output is a paid-plan right (free
  // plan: non-commercial). The platform cannot see the plan behind the key, so
  // 'unknown'. No attribution clause; no documented watermark.
  'elevenlabs': {
    licence: 'ElevenLabs Terms of Use',
    commercialUse: 'unknown',
    attributionRequired: false,
    termsUrl: 'https://elevenlabs.io/terms-of-use',
    watermark: null,
  },
  // Stock footage / photos (ai.stock.search). Not generated: `watermark` is null.
  // Pexels License: free for commercial use, attribution not required (encouraged).
  'pexels': {
    licence: 'Pexels License',
    commercialUse: true,
    attributionRequired: false,
    termsUrl: 'https://www.pexels.com/license/',
    watermark: null,
  },
  // Pixabay Content License: free for commercial use; the API terms ask that the
  // source is named wherever results are shown, so `attributionRequired` is true.
  'pixabay': {
    licence: 'Pixabay Content License',
    commercialUse: true,
    attributionRequired: true,
    termsUrl: 'https://pixabay.com/service/license-summary/',
    watermark: null,
  },
};

function licence(id) {
  const l = LICENCES[id];
  if (!l) throw new Error(`unknown licence "${id}"`);
  return { ...l };
}

module.exports = { LICENCES, licence };
