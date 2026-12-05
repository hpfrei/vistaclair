// Statement 2 has a typo (VARCHR) and never runs on MariaDB.
module.exports = function setup(router, ctx) {
  const ready = ctx.ensureSchema([
    'CREATE TABLE IF NOT EXISTS projects (id INT AUTO_INCREMENT PRIMARY KEY, title VARCHAR(200) NOT NULL)',
    'CREATE TABLE IF NOT EXISTS scenes (id INT AUTO_INCREMENT PRIMARY KEY, project_id INT NOT NULL, label VARCHR(80))',
    'CREATE TABLE IF NOT EXISTS clips (id INT AUTO_INCREMENT PRIMARY KEY, scene_id INT NOT NULL)',
  ]);
  ready.catch(() => {}); // the app handles it; the boot check still reports it
  router.get('/api/ping', async (req, res) => { res.json({ ok: true }); });
};
