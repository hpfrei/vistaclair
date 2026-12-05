// Creates its schema, then blocks the event loop forever: the boot check must
// kill the run at its timeout and still drop the throwaway schema.
module.exports = async function setup(router, ctx) {
  await ctx.ensureSchema(['CREATE TABLE IF NOT EXISTS t (id INT PRIMARY KEY)']);
  for (;;) { /* hang */ }
};
