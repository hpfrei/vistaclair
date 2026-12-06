// Mini App › Files: a delivery with two or more videos (or two or more audios)
// shows them side by side, each player under its file-name caption (files are
// named <model>[-<n>].<ext>). Pure: records in, HTML out — node --test requires
// it (test/vista-files.test.js); vista.js loads it as window.VistaMediaGrid.
// A record is { id, kind, name, title?, src, missing? } as /api/files returns it;
// src is the ticketed byte URL, so a <video>/<audio> needs no bearer header.
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.VistaMediaGrid = api;
}(typeof self !== 'undefined' ? self : this, () => {
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const PLAYABLE = { video: true, audio: true };

  // The playable, present members of `batch` of the given kind, in order.
  function groupOf(batch, kind) {
    if (!PLAYABLE[kind]) return [];
    return (batch || []).filter((f) => f && f.kind === kind && f.src && !f.missing);
  }

  const captionOf = (f) => String(f.name || f.title || 'file').replace(/\.[A-Za-z0-9]{1,5}$/, '');

  function cell(f, openId) {
    const player = f.kind === 'video'
      ? `<video class="file-media" controls playsinline preload="metadata" src="${esc(f.src)}"></video>`
      : `<audio class="file-media" controls preload="metadata" src="${esc(f.src)}"></audio>`;
    return `<div class="mgrid-cell${f.id === openId ? ' active' : ''}" data-grid-file="${esc(f.id)}">${player}`
      + `<div class="mgrid-caption" title="${esc(f.name || '')}">${esc(captionOf(f))}</div></div>`;
  }

  // The grid for the open file's kind, or '' when fewer than two such files
  // came in its delivery (the caller then shows the single player as before).
  function gridHtml(batch, kind, openId) {
    const g = groupOf(batch, kind);
    if (g.length < 2) return '';
    return `<div class="mgrid mgrid-${esc(kind)}" data-media-grid="${esc(kind)}">${g.map((f) => cell(f, openId)).join('')}</div>`;
  }

  return { gridHtml, groupOf, captionOf };
}));
