(async function () {
  const el = document.getElementById('app');
  const caps = await Bridge.call('capabilities.list');
  const last = await Bridge.call('state.get', { key: 'last' });
  const theme = await Bridge.call('settings.get', { key: 'theme' });
  await Bridge.call('state.set', { key: 'last', value: Date.now() });
  const items = await apiFetch('api/items');
  await apiFetch('api/items', { method: 'POST', body: { title: 'one' } });
  // A faked act: rejected with a typed error the app handles.
  Bridge.call('ai.prompt', { prompt: 'hi' }).catch(() => {});
  // A faked act the app does not handle: not a finding.
  Bridge.call('ai.tts', { text: 'hi' });
  new ResizeObserver(() => {}).observe(el);
  el.dataset.ready = JSON.stringify({ caps: caps.capabilities.length > 0, last, theme, items: items.length });
})();
