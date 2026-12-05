module.exports = function setup(router, ctx) {
  router.get('/api/items', async (req, res) => {
    const rows = await ctx.dbQuery('SELECT * FROM items_never_created');
    res.json(rows);
  });
};
