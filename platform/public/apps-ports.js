// === Ports: the Apps view's Ports column and Ports view (Pro client module) ===
// Pure markup helpers over the rows of `app:ports` (src/apps/ports-overview.js):
// { app, kind: 'site' | 'own', site, port, bind, domain, state, gate, error }.
// apps.js owns the data, the modal and the sends; this file only renders, so
// platform/test/apps-ports.test.js can run it without a DOM.
// docs/apps-view.md "Ports".
(function (root) {
  const DOT = { running: 'ok', starting: 'warn', stopping: 'warn', backoff: 'warn', crashed: 'bad', error: 'bad', stopped: 'dim' };
  const dotOf = (state) => DOT[state] || 'dim';
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  function byApp(rows) {
    const m = new Map();
    for (const r of rows || []) { if (!m.has(r.app)) m.set(r.app, []); m.get(r.app).push(r); }
    return m;
  }

  // [8443, 8444, 8445, 9000] → "8443–8445, 9000" (as ":8443–8445 :9000" with the colon form)
  function rangeText(ports) {
    const nums = [...ports].sort((a, b) => a - b);
    const parts = [];
    for (let i = 0; i < nums.length;) {
      let j = i;
      while (j + 1 < nums.length && nums[j + 1] === nums[j] + 1) j += 1;
      parts.push(j > i + 1 ? `:${nums[i]}–${nums[j]}` : nums.slice(i, j + 1).map((n) => ':' + n).join(' · '));
      i = j + 1;
    }
    return parts.join(' · ');
  }

  // The short items of one app's cell: website ports with the site name, own-server ports (ranges) marked "own".
  // → [{ text, state, title, kind }]
  function cellItems(rows) {
    const items = [];
    const sites = (rows || []).filter((r) => r.kind === 'site' && r.port != null).sort((a, b) => a.port - b.port);
    for (const r of sites) {
      const tip = [`website ${r.site}${r.gate ? ' (gate on)' : ''}`, `port ${r.port}`, `bind ${r.bind || '?'}`, r.domain ? `domain ${r.domain}` : 'no domain', r.state];
      if (r.error) tip.push(r.error);
      items.push({ kind: 'site', text: `:${r.port} ${r.site}`, state: r.state, title: tip.join(' · ') });
    }
    const own = (rows || []).filter((r) => r.kind === 'own' && r.port != null).sort((a, b) => a.port - b.port);
    if (own.length) {
      const wide = own.some((r) => r.bind === '0.0.0.0');
      items.push({
        kind: 'own', text: `${rangeText(own.map((r) => r.port))} own`, state: 'running',
        title: `own server (run by the app itself, read-only) · ports ${own.map((r) => r.port).join(', ')} · ${wide ? 'reachable from other machines' : 'this machine only'}`,
      });
    }
    return items;
  }

  // The <td> body: one clickable chip per item (act(app) → the click attributes). Empty when the app has no ports.
  function cellHtml(rows, app, act) {
    const items = cellItems(rows);
    if (!items.length) return '';
    return items.map((it) => `<button class="apps-port ${it.kind}" ${act ? act(app) : ''} title="${esc(it.title)}"><i class="vc-dot ${dotOf(it.state)}"></i>${esc(it.text)}</button>`).join('');
  }

  // The Ports view's table. opts: { act(app, 'settings'|'own') → click attrs for the link, focus: app name to mark }
  function viewHtml(rows, opts = {}) {
    const list = rows || [];
    if (!list.length) return '<div class="vc-hint">No app on this host uses a port.</div>';
    const head = '<thead><tr><th>App</th><th>Kind</th><th>Port</th><th>Bind</th><th>Domain</th><th>State</th><th></th></tr></thead>';
    const body = list.map((r) => {
      const hot = opts.focus && opts.focus === r.app ? ' is-focus' : '';
      const state = `<i class="vc-dot ${dotOf(r.state)}"></i>${esc(r.state)}`;
      const key = `data-pv-app="${esc(r.app)}" data-pv-site="${esc(r.site || '')}"`;
      if (r.kind === 'site') {
        return `<tr class="pv-row site${hot}" ${key}>
          <td class="pv-app">${esc(r.app)}</td>
          <td>website ${esc(r.site)}${r.gate ? ' <span class="vc-chip ok">gate on</span>' : ' <span class="vc-chip">gate off</span>'}</td>
          <td><input type="number" min="1024" max="65535" class="vc-inp pv-port" data-pv-f="port" value="${esc(r.port)}"></td>
          <td><select class="vc-inp" data-pv-f="bind"><option value="127.0.0.1"${r.bind === '127.0.0.1' ? ' selected' : ''}>127.0.0.1</option><option value="0.0.0.0"${r.bind === '0.0.0.0' ? ' selected' : ''}>0.0.0.0</option></select></td>
          <td><input type="text" class="vc-inp pv-domain" data-pv-f="domain" value="${esc(r.domain || '')}" placeholder="optional" autocomplete="off" spellcheck="false"></td>
          <td class="pv-state">${state}</td>
          <td class="pv-act"><button class="vc-btn signal" data-pv-act="save">Save</button> <button class="vc-btn" ${opts.act ? opts.act(r.app, 'settings') : ''} title="Open this app's settings at its Sites tab">Sites &#8599;</button></td>
        </tr>
        <tr class="pv-msg${hot}"><td colspan="7"><span class="vc-hint" data-pv-msg>${r.error ? esc(r.error) : ''}</span></td></tr>`;
      }
      return `<tr class="pv-row own${hot}" ${key}>
          <td class="pv-app">${esc(r.app)}</td>
          <td>own server</td>
          <td class="pv-ro">${esc(r.port)}</td>
          <td class="pv-ro">${esc(r.bind)}</td>
          <td class="pv-ro">&mdash;</td>
          <td class="pv-state">${state}</td>
          <td class="pv-act"><span class="vc-hint">run by the app</span> <button class="vc-btn" ${opts.act ? opts.act(r.app, 'own') : ''} title="Open this app's settings">Settings &#8599;</button></td>
        </tr>`;
    }).join('');
    return `<table class="apps-table pv-table">${head}<tbody>${body}</tbody></table>`;
  }

  // The patch a row's inputs make against its listed values: only what changed.
  function patchOf(row, values) {
    const patch = {};
    if (values.port !== undefined && Number(values.port) !== row.port) patch.port = Number(values.port);
    if (values.bind !== undefined && values.bind !== row.bind) patch.bind = values.bind;
    if (values.domain !== undefined && String(values.domain).trim() !== (row.domain || '')) patch.domain = String(values.domain).trim();
    return patch;
  }

  const api = { byApp, cellItems, cellHtml, viewHtml, patchOf, rangeText, dotOf };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.appsPorts = api;
})(typeof window !== 'undefined' ? window : globalThis);
