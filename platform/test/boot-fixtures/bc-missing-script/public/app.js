document.getElementById('app').textContent = 'ok';
// No network in the boot check: blocked, reported as a warn.
fetch('https://example.com/data.json').catch(() => {});
// Not a Bridge method at all: a real bug, reported even though the Bridge is faked.
Bridge.call('state.fetch', { key: 'x' });
