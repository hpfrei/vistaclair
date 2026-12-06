// vc-artifact:// uris in a chat message → download chips (images as inline
// thumbnails, video/audio as inline players; two or more of one media kind sit
// side by side in a grid, each under its file-name caption), served by the owner route /pro/artifacts/:id. Pure: text in,
// HTML out — node --test requires it (test/horst-artifacts-io.test.js). Each
// chip carries a "Files" link (data-art-files) that horst.js turns into the
// Files view opened on that artifact's delivery.
//
// It reads the two line shapes the platform writes, falling back to the bare
// uri anywhere else:
//   - name (mime, size): vc-artifact://art_…          a job outcome or a chat turn's tool files (agent/horst-jobs.js fileLines)
//   [attached: vc-artifact://art_… name mime size]    a Telegram upload (platform-horst.js)
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.HorstArtifactChips = api;
}(typeof self !== 'undefined' ? self : this, () => {
  const BASE = '/pro/artifacts/';
  const URI_RE = /vc-artifact:\/\/(art_[0-9a-f]{16}-[0-9a-f]{4})/g;
  const OUTCOME_RE = /^\s*-\s+(.+?)\s+\(([^,()]+)(?:,\s*([^()]*))?\):\s*vc-artifact:\/\/(art_[0-9a-f]{16}-[0-9a-f]{4})\s*$/;
  const ATTACHED_RE = /\[attached:\s*vc-artifact:\/\/(art_[0-9a-f]{16}-[0-9a-f]{4})\s+(.+?)\s+([a-z0-9.+-]+\/[a-z0-9.+-]+)\s+([\d.]+\s*[kKMG]?B)\]/g;
  const MEDIA_RE = /^(video|audio)\//;
  const THUMB_MIME = /^image\/(png|jpeg|gif|webp|avif|bmp)$/;

  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  // text → [{ id, uri, name, mime, size }], first mention wins, in order.
  function refsOf(text) {
    const s = String(text || '');
    const byId = new Map();
    const add = (id, name, mime, size) => {
      const cur = byId.get(id);
      if (cur && cur.mime) return;
      byId.set(id, { id, uri: 'vc-artifact://' + id, name: name || (cur && cur.name) || id, mime: mime || '', size: size || '' });
    };
    const order = [];
    for (const m of s.matchAll(URI_RE)) if (!order.includes(m[1])) order.push(m[1]);
    for (const line of s.split('\n')) {
      const m = OUTCOME_RE.exec(line);
      if (m) add(m[4], m[1], m[2].trim().toLowerCase(), (m[3] || '').trim());
    }
    for (const m of s.matchAll(ATTACHED_RE)) add(m[1], m[2], m[3].toLowerCase(), m[4]);
    return order.map((id) => byId.get(id) || { id, uri: 'vc-artifact://' + id, name: id, mime: '', size: '' });
  }

  const mediaKind = (ref) => { const m = MEDIA_RE.exec(ref.mime || ''); return m ? m[1] : ''; };
  // 'model-a-2.mp4' → 'model-a-2': the file is named <model>[-<n>].<ext>, so the
  // stem reads as the model in a side-by-side comparison.
  const captionOf = (ref) => String(ref.name || ref.id).replace(/\.[A-Za-z0-9]{1,5}$/, '');

  function playerHtml(ref, kind, href) {
    return kind === 'video'
      ? `<video class="art-player" controls playsinline preload="metadata" src="${href}"></video>`
      : `<audio class="art-player" controls preload="metadata" src="${href}"></audio>`;
  }

  // inGrid: a cell of a side-by-side group — the player under a caption.
  function chipHtml(ref, inGrid) {
    const href = BASE + encodeURIComponent(ref.id);
    const meta = [ref.mime, ref.size].filter(Boolean).join(' · ');
    const kind = mediaKind(ref);
    const thumb = THUMB_MIME.test(ref.mime)
      ? `<a class="art-thumb" href="${href}" target="_blank" rel="noopener"><img src="${href}" alt="${esc(ref.name)}" loading="lazy"></a>`
      : kind ? playerHtml(ref, kind, href) : '';
    const caption = inGrid ? `<div class="art-caption" title="${esc(ref.name)}">${esc(captionOf(ref))}</div>` : '';
    return `<div class="art-chip${kind ? ' art-media art-' + kind : ''}" data-art-id="${esc(ref.id)}">${thumb}${caption}`
      + `<a class="art-dl" href="${href}?download=1" download="${esc(ref.name)}" title="${esc(ref.uri)}">⬇ ${esc(ref.name)}</a>`
      + (meta ? ` <span class="art-meta">${esc(meta)}</span>` : '')
      + `<a class="art-files" href="#files" data-art-files="${esc(ref.id)}" title="Open in Files — everything Horst delivered to you">⧉ Files</a>`
      + '</div>';
  }

  // The chips for a message, or '' when it names no artifact. Two or more
  // videos (or two or more audios) become one side-by-side grid each, placed
  // where the first of the group stood; everything else stays a flat chip row.
  function chipsHtml(text) {
    const refs = refsOf(text);
    if (!refs.length) return '';
    const groups = { video: refs.filter((r) => mediaKind(r) === 'video'), audio: refs.filter((r) => mediaKind(r) === 'audio') };
    const done = new Set();
    const out = [];
    for (const r of refs) {
      if (done.has(r.id)) continue;
      const kind = mediaKind(r);
      const g = kind && groups[kind].length >= 2 ? groups[kind] : null;
      if (g) {
        for (const x of g) done.add(x.id);
        out.push(`<div class="art-grid art-grid-${kind}" data-art-grid="${kind}">${g.map((x) => chipHtml(x, true)).join('')}</div>`);
      } else {
        out.push(chipHtml(r, false));
      }
    }
    return `<div class="art-chips">${out.join('')}</div>`;
  }

  return { refsOf, chipHtml, chipsHtml, BASE };
}));
