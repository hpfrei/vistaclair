module.exports = function setup(router, ctx) {
  router.get('/api/ping', (req, res) => res.json({ ok: true }));
  const cfg = ctx.settings.loadSync(); // not a ctx member: throws at setup
  router.get('/api/cfg', (req, res) => res.json(cfg));
};
