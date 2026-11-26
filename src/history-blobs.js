// Large per-session settings of the saved-session history (cli-history.json)
// live in content-addressed sidecar files, so the history itself stays small
// to parse and rewrite. A worker's system prompt is ~40 KB and every saved
// session carries its own; the history held ~12 MB of them.
//
//   <dir>/<sha256 of JSON.stringify(value)>.json    the value, written once
//   entry.settings.blobs = { appendSystemPrompt: <sha>, ... }   the reference
//
// compact(entry) moves the BLOB_FIELDS of an entry's settings out (an inline
// value wins over a stale reference, so an old-format entry migrates on the
// next write); resolve(entry) puts them back. Blob files are written before
// the history that references them; prune() removes the unreferenced ones
// after the history write.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const BLOB_FIELDS = ['appendSystemPrompt', 'workerAppendSystemPrompt', 'agents'];
const MIN_BYTES = 1024;   // smaller values stay inline

const isSha = s => typeof s === 'string' && /^[0-9a-f]{64}$/.test(s);

function writeAtomic(file, text) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, file);
}

function put(dir, value) {
  const text = JSON.stringify(value);
  const sha = crypto.createHash('sha256').update(text).digest('hex');
  const file = path.join(dir, `${sha}.json`);
  if (!fs.existsSync(file)) { fs.mkdirSync(dir, { recursive: true }); writeAtomic(file, text); }
  return sha;
}

function get(dir, sha) {
  if (!isSha(sha)) return undefined;
  try { return JSON.parse(fs.readFileSync(path.join(dir, `${sha}.json`), 'utf8')); } catch { return undefined; }
}

// A copy of `entry` with its large settings moved to blob files.
function compact(dir, entry) {
  const st = entry?.settings;
  if (!st || typeof st !== 'object') return entry;
  let out = null;
  for (const k of BLOB_FIELDS) {
    if (st[k] == null) continue;
    const text = JSON.stringify(st[k]);
    if (text.length < MIN_BYTES) {
      if (st.blobs?.[k]) { out = out || { ...st, blobs: { ...st.blobs } }; delete out.blobs[k]; }
      continue;
    }
    out = out || { ...st, blobs: { ...(st.blobs || {}) } };
    out.blobs[k] = put(dir, st[k]);
    delete out[k];
  }
  if (!out) return entry;
  if (!Object.keys(out.blobs).length) delete out.blobs;
  return { ...entry, settings: out };
}

// A copy of `entry` with its referenced settings back inline. A missing blob
// file leaves the field absent (logged); an inline value is kept as is.
function resolve(dir, entry) {
  const refs = entry?.settings?.blobs;
  if (!refs || typeof refs !== 'object') return entry;
  const st = { ...entry.settings };
  delete st.blobs;
  for (const [k, sha] of Object.entries(refs)) {
    if (st[k] != null) continue;
    const v = get(dir, sha);
    if (v === undefined) console.error(`history blob ${String(sha).slice(0, 12)} (${k}) of ${entry.id || '?'} is missing`);
    else st[k] = v;
  }
  return { ...entry, settings: st };
}

function referenced(list) {
  const s = new Set();
  for (const e of list) for (const sha of Object.values(e?.settings?.blobs || {})) s.add(sha);
  return s;
}

// Remove every blob file no entry of `list` references.
function prune(dir, list) {
  let files;
  try { files = fs.readdirSync(dir); } catch { return 0; }
  const keep = referenced(list);
  let n = 0;
  for (const f of files) {
    const m = /^([0-9a-f]{64})\.json$/.exec(f);
    if (m && !keep.has(m[1])) { try { fs.unlinkSync(path.join(dir, f)); n++; } catch {} }
  }
  return n;
}

module.exports = { BLOB_FIELDS, compact, resolve, prune, writeAtomic };
