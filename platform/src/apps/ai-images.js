// Image input of an ai.prompt call (`images`): the vision facts of a text model
// and the one normaliser that turns a caller's image list into Anthropic image
// content blocks — or throws before anything is spawned. Used by ai-service.js
// (aiPrompt / aiPromptOnce, publicModelShape); docs/capabilities.md "ai images".
//
// Errors (err.code, err.index = the image's position, err.limit when one applies):
//   E_NO_VISION     the resolved model takes no images
//   E_IMAGE_LIMIT   more than maxImages, or one image over maxImageBytes
//   E_BAD_PARAMS    malformed entry, bad base64/dataUri, unsupported or
//                   mismatched type, a path outside the app, an unreadable artifact

const fs = require('fs');
const path = require('path');
const readScopeLib = require('./ai-read-scope');

const MB = 1024 * 1024;
// Raw bytes. Anthropic's per-image limit (5 MB) is measured on the base64 text,
// which is 4/3 of the raw size: 3.75 MiB raw is 5 MiB once encoded.
const ANTHROPIC_MAX_IMAGE_BYTES = Math.floor(5 * MB * 3 / 4);

// The one table (docs/capabilities.md mirrors it). Anything not matched: no vision.
const VISION_FAMILIES = [
  { provider: 'anthropic', re: /claude|^(opus|sonnet|haiku|fable|mythos)$/i, maxImages: 20, maxImageBytes: ANTHROPIC_MAX_IMAGE_BYTES, imageMimeTypes: ['image/jpeg', 'image/png', 'image/gif', 'image/webp'] },
  { provider: 'google', re: /gemini/i, maxImages: 20, maxImageBytes: ANTHROPIC_MAX_IMAGE_BYTES, imageMimeTypes: ['image/jpeg', 'image/png', 'image/webp'] },
];
const NO_VISION = Object.freeze({ vision: false, maxImages: 0, maxImageBytes: 0, imageMimeTypes: [] });

// Vision facts of a registry model ({ providerKey, name, modelId }) or a bare
// ref string. A registry entry's own boolean `vision` wins over the derivation
// (false turns a family off; true needs a family to borrow the limits from).
function visionOf(m) {
  const model = typeof m === 'string' ? { name: m } : (m || {});
  const ids = [model.name, model.modelId].filter((s) => typeof s === 'string' && s);
  if (model.vision === false) return { ...NO_VISION };
  const fam = VISION_FAMILIES.find((f) => (!model.providerKey || model.providerKey === f.provider) && ids.some((id) => f.re.test(id)));
  if (!fam) return { ...NO_VISION };
  return { vision: true, maxImages: fam.maxImages, maxImageBytes: fam.maxImageBytes, imageMimeTypes: [...fam.imageMimeTypes] };
}

function fail(code, message, extra = {}) {
  return Object.assign(new Error(message), { code, ...extra });
}

// The type the bytes say they are, or null.
function sniffMime(buf) {
  if (!buf || buf.length < 12) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.slice(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  const head = buf.slice(0, 6).toString('latin1');
  if (head === 'GIF87a' || head === 'GIF89a') return 'image/gif';
  if (buf.slice(0, 4).toString('latin1') === 'RIFF' && buf.slice(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  return null;
}

const B64_RE = /^[A-Za-z0-9+/]*={0,2}$/;
const DATA_URI_RE = /^data:([a-z0-9.+-]+\/[a-z0-9.+-]+);base64,(.*)$/is;

// Decode base64 text with its size checked BEFORE decoding.
function decodeB64(text, i, limit, what) {
  const b64 = String(text).replace(/\s+/g, '');
  if (!b64 || b64.length % 4 !== 0 || !B64_RE.test(b64)) throw fail('E_BAD_PARAMS', `images[${i}]: ${what} is not valid base64`, { index: i });
  const size = b64.length / 4 * 3 - (b64.endsWith('==') ? 2 : b64.endsWith('=') ? 1 : 0);
  if (size > limit) throw fail('E_IMAGE_LIMIT', `images[${i}]: ${size} bytes is over maxImageBytes (${limit}) for this model`, { index: i, limit });
  return Buffer.from(b64, 'base64');
}

// images[i] → { buf, declared } (declared = the type the caller named, or null).
function readOne(img, i, { appName, appDir, denyPaths, limit, artifacts }) {
  if (!img || typeof img !== 'object' || Array.isArray(img)) throw fail('E_BAD_PARAMS', `images[${i}] must be an object with one of path, base64, dataUri, artifact`, { index: i });
  const sources = ['path', 'base64', 'dataUri', 'artifact'].filter((k) => img[k] !== undefined && img[k] !== null);
  if (sources.length !== 1) throw fail('E_BAD_PARAMS', `images[${i}] needs exactly one of path, base64, dataUri, artifact (got ${sources.length ? sources.join(', ') : 'none'})`, { index: i });
  const src = sources[0];
  if (typeof img[src] !== 'string' || !img[src]) throw fail('E_BAD_PARAMS', `images[${i}].${src} must be a non-empty string`, { index: i });
  if (img.mimeType !== undefined && typeof img.mimeType !== 'string') throw fail('E_BAD_PARAMS', `images[${i}].mimeType must be a string`, { index: i });
  const declaredArg = img.mimeType ? img.mimeType.toLowerCase() : null;

  if (src === 'path') {
    const p = img.path;
    if (path.isAbsolute(p)) throw fail('E_BAD_PARAMS', `images[${i}].path must be relative to the app directory`, { index: i });
    let root;
    try { root = fs.realpathSync(appDir); } catch { throw fail('E_BAD_PARAMS', `images[${i}].path: the app directory is not readable`, { index: i }); }
    // The read-scope confinement (no "..", symlinks followed, deny list): the
    // app directory is the only root.
    const verdict = readScopeLib.checkPath(p, { roots: [root], denyPaths: denyPaths || [] }, root, `images[${i}].path`);
    if (!verdict.allow) throw fail('E_BAD_PARAMS', verdict.reason, { index: i });
    const real = readScopeLib.resolveTarget(p, root).real;
    let st;
    try { st = fs.statSync(real); } catch { throw fail('E_BAD_PARAMS', `images[${i}].path: ${p} does not exist`, { index: i }); }
    if (!st.isFile()) throw fail('E_BAD_PARAMS', `images[${i}].path: ${p} is not a file`, { index: i });
    if (st.size > limit) throw fail('E_IMAGE_LIMIT', `images[${i}]: ${st.size} bytes is over maxImageBytes (${limit}) for this model`, { index: i, limit });
    return { buf: fs.readFileSync(real), declared: declaredArg };
  }
  if (src === 'base64') {
    if (!declaredArg) throw fail('E_BAD_PARAMS', `images[${i}]: base64 needs mimeType`, { index: i });
    return { buf: decodeB64(img.base64, i, limit, 'base64'), declared: declaredArg };
  }
  if (src === 'dataUri') {
    const m = DATA_URI_RE.exec(img.dataUri);
    if (!m) throw fail('E_BAD_PARAMS', `images[${i}].dataUri must be data:image/<type>;base64,<data>`, { index: i });
    const uriType = m[1].toLowerCase();
    if (declaredArg && declaredArg !== uriType) throw fail('E_BAD_PARAMS', `images[${i}]: mimeType ${declaredArg} differs from the dataUri's ${uriType}`, { index: i });
    return { buf: decodeB64(m[2], i, limit, 'dataUri'), declared: uriType };
  }
  // artifact: a vc-artifact:// ref this app may read (app-artifacts.js).
  const store = artifacts || require('./app-artifacts');
  const rec = store.get(img.artifact);
  if (!rec || !store.canRead({ type: 'app', app: appName }, img.artifact)) throw fail('E_BAD_PARAMS', `images[${i}].artifact: unknown artifact, or this app may not read it`, { index: i });
  if (rec.size > limit) throw fail('E_IMAGE_LIMIT', `images[${i}]: ${rec.size} bytes is over maxImageBytes (${limit}) for this model`, { index: i, limit });
  let buf;
  try { buf = fs.readFileSync(store.blobPath(img.artifact)); } catch { throw fail('E_BAD_PARAMS', `images[${i}].artifact: the bytes are not readable`, { index: i }); }
  return { buf, declared: declaredArg };
}

// images (the caller's list) → Anthropic image content blocks, in caller order,
// or a throw. null/undefined → null (no images: the call runs as without them).
// `model` = the resolved registry model or the ref the call will run on.
function prepareImages(images, { appName, appDir, model, denyPaths, artifacts } = {}) {
  if (images === undefined || images === null) return null;
  if (!Array.isArray(images)) throw fail('E_BAD_PARAMS', 'images must be an array of { path | base64 | dataUri | artifact, mimeType? }');
  if (images.length === 0) return null;
  const v = visionOf(model);
  const modelName = (model && typeof model === 'object' ? model.name || model.modelId : model) || 'default';
  if (!v.vision) throw fail('E_NO_VISION', `model "${modelName}" takes no images (ai.models: vision false)`, { index: 0, model: modelName });
  if (images.length > v.maxImages) throw fail('E_IMAGE_LIMIT', `${images.length} images is over maxImages (${v.maxImages}) for model "${modelName}"`, { index: v.maxImages, limit: v.maxImages });
  return images.map((img, i) => {
    const { buf, declared } = readOne(img, i, { appName, appDir, denyPaths, limit: v.maxImageBytes, artifacts });
    if (buf.length > v.maxImageBytes) throw fail('E_IMAGE_LIMIT', `images[${i}]: ${buf.length} bytes is over maxImageBytes (${v.maxImageBytes}) for model "${modelName}"`, { index: i, limit: v.maxImageBytes });
    const sniffed = sniffMime(buf);
    if (!sniffed || !v.imageMimeTypes.includes(sniffed)) throw fail('E_BAD_PARAMS', `images[${i}]: ${sniffed || 'not a recognised image'} is not one of ${v.imageMimeTypes.join(', ')} for model "${modelName}"`, { index: i });
    const want = declared === 'image/jpg' ? 'image/jpeg' : declared;
    if (want && want !== sniffed) throw fail('E_BAD_PARAMS', `images[${i}]: declared ${declared} but the bytes are ${sniffed}`, { index: i });
    return { type: 'image', source: { type: 'base64', media_type: sniffed, data: buf.toString('base64') } };
  });
}

// The stdin of a `claude -p --input-format stream-json` run: one user turn,
// the images first (caller order), then the text.
function streamJsonUserTurn(blocks, text) {
  return JSON.stringify({ type: 'user', message: { role: 'user', content: [...blocks, { type: 'text', text: String(text) }] } }) + '\n';
}

module.exports = { visionOf, prepareImages, sniffMime, streamJsonUserTurn, VISION_FAMILIES, ANTHROPIC_MAX_IMAGE_BYTES };
