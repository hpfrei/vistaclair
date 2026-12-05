#!/usr/bin/env node
// The app's runtime error log, from inside a build/change session — no live
// server needed: it reads the file the platform persists (src/apps/app-errors.js).
//
//   node ../../platform/scripts/app-errors.js <appDir> [--since 1h] [--source browser|server]
//                                              [--limit N] [--json] [--dir <app-errors dir>]
//
// <appDir> is the app's directory (`.` from a session); the app is its folder
// name and the log lives in `<appsDir>/../data/app-errors/<app>.json` (--dir
// overrides). One line per entry, newest first:
//   browser  public/storyboard.js:27:9  TypeError: VM.onReset is not a function  ×7  first 14:02:11 last 14:02:12
//   server   GET /api/projects → 500 "ER_NO_SUCH_TABLE…"  ×3  first … last …
// Same entries as `events.errors` and `.vistaclair/errors.json`, already redacted.

const fs = require('fs');
const path = require('path');
const errors = require('../src/apps/app-errors');

function parseArgs(argv) {
  const o = { json: false };
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--json') o.json = true;
    else if (['--since', '--source', '--limit', '--dir'].includes(a)) o[a.slice(2)] = argv[++i];
    else if (a === '-h' || a === '--help') o.help = true;
    else rest.push(a);
  }
  o.appDir = rest[0];
  return o;
}

function main() {
  const o = parseArgs(process.argv.slice(2));
  if (o.help || !o.appDir) {
    console.error('usage: app-errors.js <appDir> [--since 1h] [--source browser|server] [--limit N] [--json] [--dir <dir>]');
    return o.help ? 0 : 2;
  }
  const appDir = fs.existsSync(o.appDir) ? fs.realpathSync(o.appDir) : path.resolve(o.appDir);
  const app = path.basename(appDir);
  const dir = o.dir || path.join(path.dirname(appDir), '..', 'data', 'app-errors');
  let res;
  try { res = errors.select(errors.readFile(app, dir), { since: o.since, source: o.source, limit: o.limit }); }
  catch (err) { console.error(`app-errors: ${err.message}`); return 2; }
  if (o.json) { console.log(JSON.stringify({ app, total: res.total, entries: res.entries }, null, 2)); return 0; }
  if (!res.entries.length) { console.log(`No errors recorded for ${app}${o.since ? ` in the last ${o.since}` : ''}.`); return 0; }
  for (const e of res.entries) console.log(errors.formatLine(e));
  if (res.total > res.entries.length) console.log(`… ${res.total - res.entries.length} more (raise --limit)`);
  return 0;
}

process.exitCode = main();
