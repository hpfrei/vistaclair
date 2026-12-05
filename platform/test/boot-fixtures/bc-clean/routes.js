module.exports = function setup(router, ctx) {
  const ready = ctx.ensureSchema([
    'CREATE TABLE IF NOT EXISTS items (id INT AUTO_INCREMENT PRIMARY KEY, title VARCHAR(200) NOT NULL)',
    'CREATE INDEX idx_items_title ON items (title)',
  ]);
  ctx.events.declare([{ kind: 'item.created', description: 'An item was created' }]);
  ctx.telegram.onUpdate(() => {});
  router.use(async (req, res, next) => { await ready; next(); });
  router.get('/api/items', async (req, res) => res.json(await ctx.dbQuery('SELECT * FROM items')));
  router.post('/api/items', async (req, res) => {
    const r = await ctx.dbQuery('INSERT INTO items (title) VALUES (?)', [req.body.title]);
    res.json({ id: r.insertId });
  });
};
