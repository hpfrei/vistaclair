# Session retention

Old session folders (`<sessionsRoot>/<key>/`: `TODO.md`, `NOTES.md`, `transcript.jsonl`, `uploads/`) lose
their images first and are deleted later (`src/session-prune.js`). Off until the owner sets the ages.

## Settings

Two global settings of `src/session-prefs.js` (`docs/session-limits.md`), both `0` = off:

| Key | Step |
|---|---|
| `pruneImagesDays` | images (png, jpg, jpeg, webp, gif), anywhere in the folder, so `uploads/` too, are deleted; everything else stays |
| `pruneFolderDays` | `beforeDelete(dir)` runs (`persistFolderTotals`, which keeps the folder's cost totals in `run.json`), then the folder is deleted |

Age = days since the newest mtime of `TODO.md`, `NOTES.md`, `transcript.jsonl`. A folder past both ages
is deleted whole. A directory with none of the three files is never touched. A failing `beforeDelete`
keeps the folder.

## Never touched

`createIsLive()` (`src/session-prune.js`) names the protected folders; a throw counts as protected, and
a failed refresh plans nothing:

- the `sessionDir` of any tab of the session manager (running or not);
- the `sessionDir` of a saved session (`mgr.listSaved()`: paused or resumable) and of an entry of
  `data/cli-open-tabs.json`;
- the orchestrator folder and every worker folder of a run that is not `closed`;
- a folder that is, or holds, a run's `runDir` (`run.json`).

Outside the roots nothing is touched: a root is `data/sessions` plus the `sessionsRoot` of every run of
`listRuns()`; only direct child directories of a root are candidates; a symlink (folder or file) is never
followed; the path must resolve to itself inside the root. Protection is checked again right before a delete.

## When

`server.js`: a sweep after the tab restore at boot and once a day (`sweepSessionFolders()`); with both ages
at 0 it reads the two settings and deletes nothing. It logs one line when it removed something.

## Preview

`GET /api/sessions/prune-preview` (dashboard auth, `src/api.js`) → what the next sweep would delete,
nothing is deleted:
`{ imagesDays, folderDays, images: { folders, files, bytes, items: [{ dir, ageDays, files, bytes }] }, folders: { …same } }`.
`run()` removes exactly what a preview at that moment lists.

Tests: `test/session-prune.test.js`.
