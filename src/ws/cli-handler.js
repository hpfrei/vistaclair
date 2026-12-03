// WebSocket handler for the in-browser CLI terminal: tab lifecycle, input,
// file upload, resize, settings, scrollback, and saved-session management.
// Registered on the dashboard broadcaster under the 'cli:' prefix, and 'sdk:'
// for the Agent SDK panel (src/sdk-session.js): send, interrupt, setModel,
// history, todo. An external session's tab (src/external-session.js) takes the
// same messages through its add-on's adapter: same replies, the adapter's
// errors in the reply's own error shape.

const fs = require('fs');
const path = require('path');
const WebSocket = require('ws');
const caps = require('../capabilities');
const { DATA_HOME, ensureDir } = require('../utils');
const createProxyRouter = require('../proxy');
const { clearPendingQuestionsForTab } = createProxyRouter;
const folders = require('../session-folders');
const { readTranscriptPage, historyTotals } = require('../sdk-session');

const PROJECT_ROOT = DATA_HOME;
const PREFIXES = ['cli:', 'sdk:'];
const UUID_RE = /^[0-9a-f-]{36}$/i;
const SCROLLBACK_CHUNK_SIZE = 16 * 1024;

function sendScrollbackChunked(ws, tabId, data) {
  if (data.length <= SCROLLBACK_CHUNK_SIZE) {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: 'cli:output', tabId, data }));
    }
    return;
  }
  let offset = 0;
  function sendNext() {
    if (offset >= data.length || ws.readyState !== WebSocket.OPEN) return;
    const chunk = data.slice(offset, offset + SCROLLBACK_CHUNK_SIZE);
    offset += SCROLLBACK_CHUNK_SIZE;
    ws.send(JSON.stringify({ type: 'cli:output', tabId, data: chunk }));
    setImmediate(sendNext);
  }
  sendNext();
}

// One saved session removed, the Sessions tab row's delete and the close
// menu's "remove interaction" alike. Returns { done: true }, or why not:
// { error } (an orchestrator goes with its run), { refused } (a worker needing
// a confirm; `force` skips it) or { done: false } (a running session, or not listed).
function deleteSavedOne(bc, id, force) {
  const mgr = bc.cliSessionManager;
  const entry = mgr.findSaved(id);
  const st = entry?.settings?.orchestration;
  if (st?.role === 'orchestrator') return { error: 'An orchestrator is deleted with its whole run (Delete run).' };
  // A worker's worktree goes with it; uncommitted changes there are
  // confirmed like an unfinished worker (one confirm covers both).
  if (st?.role === 'worker' && !force) {
    const group = mgr.getSavedSessions().find(s => s.id === id)?.group;
    const dirty = bc.orchestration?.memberDirty(entry) || [];
    const reasons = [];
    if (group && !group.completed && !group.runMissing) reasons.push('This worker has not finished its work. Deleting it abandons it: its orchestrator will not resume it.');
    if (dirty.length) reasons.push(`Its worktree has uncommitted changes, lost if it is deleted: ${dirty.map(d => d.path).join(', ')}`);
    if (reasons.length) return { refused: reasons.join('\n\n') };
  }
  mgr.deleteSavedSession(id);
  if (!entry || mgr.findSaved(id)) return { done: false };
  if (st?.role === 'worker') bc.orchestration?.noteMemberDeleted(entry, { force });
  return { done: true };
}

// The one whole-run delete (the run card's, and an orchestrator tab's Close and
// remove interaction): orchestration.deleteRun, its outcome to the requester;
// every other client hears orchestration:run { deleted } and the tab list.
function deleteRunAndReply(send, bc, msg) {
  const runId = String(msg.runId || '');
  actionResult(send, 'deleteRun', { ...msg, runId }, () => bc.orchestration.deleteRun(runId, { force: msg.force === true }));
  send(bc.cliSessionManager.savedSessionsMessage());
}

// The owner's text into an SDK session: the one path of the panel's sdk:send and
// the voice middleman's `send`. An external tab: its adapter's submit (`how:
// 'external'`, `done` settles). A run's orchestrator: the owner log records it,
// and during a refresh it waits for the fresh orchestrator (`how:
// 'queued-refresh'`). Else session.submit. Throws when it cannot be sent (not
// running, an image refused). → { how: 'submitted'|'queued-refresh'|'external', text, ... }
function ownerSend(bc, session, text, { images } = {}) {
  const body = String(text ?? '');
  const imgs = Array.isArray(images) ? images : [];
  if (session?.external) return { how: 'external', text: body, done: session.call('submit', body, { images: imgs }) };
  if (!session) throw new Error('that Agent SDK session is not running');
  // A run's orchestrator: the owner log records it at the send, and
  // during a refresh it waits for the fresh orchestrator instead.
  const out = bc.orchestration?.ownerSubmit ? bc.orchestration.ownerSubmit(session, body, { images: imgs }) : null;
  if (!out) return { how: 'submitted', text: body, ...(session.submit(body, { images: imgs }) || {}) };
  return { ...out, text: body };
}

function handleMessage(ws, msg, bc) {
  const send = (data) => ws.send(JSON.stringify(data));
  // A reply after an await: the requester may have gone meanwhile.
  const sendLater = (data) => { try { if (ws.readyState === WebSocket.OPEN) send(data); } catch {} };
  const mgr = bc.cliSessionManager;
  if (!mgr) return;

  switch (msg.type) {
    case 'cli:newTab': {
      const newTabId = mgr.nextTabId();
      mgr.getOrCreate(newTabId);
      // Echo the client's correlation id so it can match the reply to the
      // request it made, instead of assuming replies arrive in request order.
      send({ type: 'cli:newTab', tabId: newTabId, reqId: msg.reqId || null });
      break;
    }
    case 'cli:open': {
      // "New CLI in directory…": openCli opens an Agent SDK session as an
      // orchestrator, asks a terminal Simple / Orchestrator and an SDK
      // session's billing (the same ask an app's Change gets) — only what the
      // message leaves open — then mints the tab and launches it. The tab reaches every
      // client through cli:tabs; the reply lets the requester switch to it.
      if (!msg.cwd || !bc.orchestration) break;
      const cols = msg.cols || 80;
      const rows = msg.rows || 24;
      const reply = (data) => { if (ws.readyState === WebSocket.OPEN) send({ type: 'cli:opened', reqId: msg.reqId || null, ...data }); };
      // The result is spread into cli:opened: opening the running session of a second start is { tabId, existing: true }.
      bc.orchestration.openCli({
        cwd: msg.cwd, cols, rows, autoMemory: msg.autoMemory === true,
        ...(msg.engine === 'cli' || msg.engine === 'sdk' ? { engine: msg.engine } : {}),
        ...(msg.mode === 'simple' || msg.mode === 'orchestrator' ? { mode: msg.mode } : {}),
        manual: true,
        // A simple session in its own git worktree (src/cli-isolation.js).
        ...(msg.isolation === 'worktree' ? { isolation: 'worktree', landOnClose: msg.landOnClose === true } : {}),
        // The requesting viewer sized the PTY, so it starts as the owner.
        beforeLaunch: (tabId) => mgr.getOrCreate(tabId).resizeFrom(ws, cols, rows),
      }).then(reply, (err) => reply({ error: err.message }));
      break;
    }
    case 'cli:closeTab':
      if (msg.tabId && mgr.getExternal?.(msg.tabId)) {
        // The add-on closes it, and unregisters the tab when it goes.
        clearPendingQuestionsForTab(msg.tabId);
        settle(mgr.getExternal(msg.tabId).call('close'), null, (e) => actionReply(sendLater, 'close', msg, { error: e.message }));
        break;
      }
      // Close and remove interaction on an orchestrator tab the owner confirmed
      // (the dashboard dialog, `deleteRun: true`): the whole run goes through
      // orchestration.deleteRun, the run card's Delete run, with its guards
      // (a member mid-turn, a dirty worktree: cli:actionResult { refused }, the
      // client asks again with `force`). Unconfirmed it stays refused below.
      if (msg.tabId && msg.forget && msg.deleteRun === true) {
        const st = mgr.get(msg.tabId)?.getSettings?.().orchestration;
        if (st?.role === 'orchestrator' && st.runId) {
          deleteRunAndReply(send, bc, { runId: st.runId, force: msg.force === true });
          break;
        }
      }
      if (msg.tabId) {
        // A run member closes only when orchestration allows it: a worker once
        // its work is complete (or force-closed: abandoned), an orchestrator
        // while none of its workers runs.
        const check = bc.orchestration?.closeCheck(msg.tabId, { force: msg.force === true }) || { ok: true };
        if (!check.ok) {
          send({ type: 'cli:closeRefused', tabId: msg.tabId, reason: check.reason, canForce: !!check.canForce, forget: !!msg.forget });
          break;
        }
        // `forget` also drops the session from the resume list, the same as
        // the × on a saved session in the "+" menu. Read the sessId first:
        // remove() discards the session object.
        const forgetId = msg.forget ? mgr.get(msg.tabId)?.sessId : null;
        clearPendingQuestionsForTab(msg.tabId);
        mgr.remove(msg.tabId);
        // The Sessions tab row's own delete (deleteSavedOne: a worker's run
        // record and worktree go with it, an orchestrator and a worker with
        // unsaved work are refused), then every client's Sessions tab hears
        // the new list. A refusal reaches the requester as the row's does.
        if (forgetId) {
          const r = deleteSavedOne(bc, forgetId, false);
          if (r.error) send({ type: 'cli:actionResult', action: 'delete', error: r.error });
          else if (r.refused) send({ type: 'cli:deleteRefused', sessionId: forgetId, canForce: true, reason: r.refused });
          bc.broadcast(mgr.savedSessionsMessage());
        }
        mgr.broadcastTabs();
      }
      break;
    case 'cli:land':
      // An isolated session's branch into its base; every client hears the
      // outcome as cli:landing.
      if ((msg.tabId || msg.sessId) && mgr.isolation) {
        mgr.isolation.land({ tabId: msg.tabId, sessId: msg.sessId }).then((r) => {
          // Stopped before it started (not isolated, already landing): only the requester hears it.
          if (!r.at && ws.readyState === WebSocket.OPEN) send({ type: 'cli:landing', tabId: msg.tabId || null, sessId: msg.sessId || null, ...r });
        }, (e) => console.error('[cli-isolation] land:', e.message));
      }
      break;
    case 'cli:spawn':
      if (msg.tabId && msg.cwd) {
        // The spawning viewer sized the PTY, so it starts as the owner.
        mgr.getOrCreate(msg.tabId).resizeFrom(ws, msg.cols || 80, msg.rows || 24);
        if (msg.shell) {
          const session = mgr.getOrCreate(msg.tabId);
          session.spawnShell(msg.cwd, msg.cols || 80, msg.rows || 24);
        } else {
          if (msg.hidden) {
            const session = mgr.getOrCreate(msg.tabId);
            session.hidden = true;
          }
          mgr.spawn(msg.tabId, msg.cwd, msg.cols || 80, msg.rows || 24, { resumeSessionId: msg.resumeSessionId || undefined, autoMemory: msg.autoMemory === true });
          if (msg.prompt) {
            mgr.writeWhenReady(msg.tabId, msg.prompt);
            if (msg.autoSubmit) {
              mgr.writeWhenReady(msg.tabId, '\r', 200);
            }
          }
        }
      }
      break;
    case 'cli:input':
      if (msg.tabId) {
        // Whoever types owns the PTY size (see CliSession.claim).
        mgr.claim(ws, msg.tabId);
        mgr.write(msg.tabId, msg.data || '');
      }
      break;
    case 'cli:claim':
      // Focus/tap without a keystroke — a phone viewer wants the reflow.
      if (msg.tabId) {
        if (msg.cols && msg.rows) mgr.resizeFrom(ws, msg.tabId, msg.cols, msg.rows);
        mgr.claim(ws, msg.tabId);
      }
      break;
    case 'cli:uploadFile':
      if (msg.tabId && msg.data) {
        try {
          const match = (msg.data || '').match(/^data:([^;]*);base64,(.+)$/);
          if (!match) throw new Error('Invalid data URL');
          const session = mgr.get(msg.tabId);
          const dir = path.join(DATA_HOME, 'interactions', session?.sessId || msg.tabId);
          const saved = require('../session-uploads').saveUpload(dir, msg.filename, Buffer.from(match[2], 'base64'));
          const safeName = saved.name, filePath = saved.path;

          const ext = path.extname(safeName).toLowerCase();
          const isImage = ['.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg'].includes(ext);
          const injection = isImage
            ? `the image at ${filePath} must be read and contains: `
            : `the file at ${filePath} has been provided and `;
          mgr.write(msg.tabId, injection);
          send({ type: 'cli:fileUploaded', tabId: msg.tabId, filePath });
        } catch (err) {
          send({ type: 'cli:fileUploaded', tabId: msg.tabId, error: err.message });
        }
      }
      break;
    case 'cli:resize':
      // Honoured only from the viewer that owns the session; a second
      // browser opening the tab must not reflow the first one's terminal.
      if (msg.tabId) mgr.resizeFrom(ws, msg.tabId, msg.cols || 80, msg.rows || 24);
      break;
    case 'cli:kill':
      if (msg.tabId) {
        clearPendingQuestionsForTab(msg.tabId);
        const ext = mgr.getExternal?.(msg.tabId);
        if (ext) settle(ext.call('kill'), null, (e) => actionReply(sendLater, 'kill', msg, { error: e.message }));
        else mgr.kill(msg.tabId);
      }
      break;
    case 'cli:settings':
      if (msg.tabId && msg.settings) {
        mgr.updateSettings(msg.tabId, msg.settings);
        const session = mgr.get(msg.tabId);
        if (session) {
          send({ type: 'cli:settingsData', tabId: msg.tabId, settings: session.getSettings() });
        }
      }
      break;
    case 'cli:getSettings':
      if (msg.tabId) {
        const session = mgr.get(msg.tabId) || mgr.getExternal?.(msg.tabId) || null;
        // Carries the credential join, so the picker reads `usable` instead of
        // deciding for itself what an absent API key means.
        const models = caps.listModelsWithAvailability(PROJECT_ROOT);
        const sessId = session && !session.external && session.sessId;
        send({
          type: 'cli:settingsData',
          tabId: msg.tabId,
          settings: session ? session.getSettings() : {},
          models,
          hasSubscription: caps.hasClaudeSubscription(),
          interactionsDir: sessId ? path.join(DATA_HOME, 'interactions', sessId) : null,
        });
      }
      break;
    case 'cli:requestScrollback':
      if (msg.tabId) {
        const session = mgr.get(msg.tabId);
        const scrollback = session?.getScrollback();
        if (scrollback) sendScrollbackChunked(ws, msg.tabId, scrollback);
      }
      break;
    case 'cli:getSavedSessions':
      send(mgr.savedSessionsMessage());
      break;
    case 'cli:deleteSavedSession':
      if (msg.sessionId) {
        const r = deleteSavedOne(bc, msg.sessionId, msg.force === true);
        if (r.error) send({ type: 'cli:actionResult', action: 'delete', error: r.error });
        else if (r.refused) send({ type: 'cli:deleteRefused', sessionId: msg.sessionId, canForce: true, reason: r.refused });
        else send(mgr.savedSessionsMessage());
      }
      break;
    case 'cli:deleteSavedSessions': {
      // The Sessions tab's multiselect: each id through the single-row delete,
      // each run id through the Delete run (orchestration.deleteRun, not
      // forced). One answer with the refreshed list and how many were left
      // (an orchestrator, an unfinished or dirty worker, a running session, a
      // run with working members or dirty worktrees).
      const clean = (a) => [...new Set(Array.isArray(a) ? a.filter(i => typeof i === 'string' && i) : [])];
      const ids = clean(msg.ids);
      const runIds = clean(msg.runIds);
      let removed = 0;
      let error;
      try {
        for (const id of ids) if (deleteSavedOne(bc, id, false).done) removed++;
        for (const runId of runIds) {
          try { if (bc.orchestration && !bc.orchestration.deleteRun(runId, { force: false }).refused) removed++; } catch {}
        }
      } catch (e) { error = e?.message || String(e); }
      const total = ids.length + runIds.length;
      send({ ...mgr.savedSessionsMessage(), deleted: removed, skipped: total - removed });
      // The client's busy indicator ends on this, success or error.
      send({ type: 'cli:deleteSavedSessionsDone', ok: !error, ...(error ? { error } : {}), deleted: removed, skipped: total - removed });
      break;
    }
    // --- Pause / resume (src/session-control.js, src/orchestration.js) ---
    case 'cli:pause': {
      // A run's orchestrator pauses the whole run; a worker only through it.
      const session = msg.tabId ? mgr.get(msg.tabId) : null;
      const st = session?.getSettings().orchestration;
      actionResult(send, 'pause', msg, () => {
        if (st?.role === 'worker') throw new Error('A worker is paused through its orchestrator: pause the run.');
        if (st?.role === 'orchestrator') return bc.orchestration.pauseRun(st.runId);
        return bc.sessionControl.pause(msg.tabId);
      });
      break;
    }
    case 'cli:pauseRun':
      actionResult(send, 'pause', msg, () => bc.orchestration.pauseRun(String(msg.runId || '')));
      break;
    case 'cli:runMaxWorkers':
      // The orchestrator tab's "Workers: N" select: the run's worker limit
      // (orchestration.setRunMaxWorkers; every client sees it by the
      // orchestration:run push).
      actionResult(send, 'maxWorkers', msg, () => bc.orchestration.setRunMaxWorkers(String(msg.runId || ''), msg.maxWorkers));
      break;
    case 'cli:interrupt': {
      const ext = msg.tabId ? mgr.getExternal?.(msg.tabId) : null;
      if (ext) settle(ext.call('interrupt'), () => actionReply(sendLater, 'interrupt', msg, { ok: true }), (e) => actionReply(sendLater, 'interrupt', msg, { error: e.message }));
      else actionResult(send, 'interrupt', msg, () => bc.sessionControl.interrupt(msg.tabId));
      break;
    }
    case 'cli:sessionModelMap': {
      // The SDK toolbar's Models dialog: a run member's tab routes the whole
      // run (orchestration.setRunModelMap: every member, and the workers
      // launched later); a plain tab only itself.
      const session = msg.tabId ? mgr.get(msg.tabId) : null;
      const st = session?.getSettings().orchestration;
      actionResult(send, 'modelMap', msg, () => {
        if (!session) throw new Error('that tab is not open');
        if (st?.runId) return bc.orchestration.setRunModelMap(st.runId, msg.modelMap);
        const given = msg.modelMap && typeof msg.modelMap === 'object' ? msg.modelMap : {};
        const modelMap = Object.fromEntries(['fable', 'opus', 'sonnet', 'haiku'].map(f => [f, typeof given[f] === 'string' && given[f] ? given[f] : null]));
        mgr.updateSettings(msg.tabId, { modelMap });
        mgr.noteSettingsChanged(session);
        return { modelMap, sessions: 1 };
      });
      break;
    }
    case 'cli:sessionAuth': {
      // The SDK toolbar's billing toggle (by tabId) and a usage-limit
      // notice's "Continue on API credits" (by sessId, continue: true): a
      // run member switches the whole run (orchestration.setRunAuth: every
      // member, and the workers launched later); a plain tab only itself.
      // An ended session is no longer live: its saved entry takes it, so
      // its resume runs on the new billing.
      const sessId = String(msg.sessId || '');
      const session = (msg.tabId && (mgr.get(msg.tabId) || mgr.getExternal?.(msg.tabId))) || mgr.getBySessId(sessId);
      const auth = String(msg.auth || '');
      const continueTurn = msg.continue === true;
      if (session?.external) {
        // The add-on switches it (a remote run member: its whole run).
        if (auth !== 'apikey' && auth !== 'subscription') {
          actionReply(send, 'auth', msg, { error: 'auth must be "apikey" or "subscription"' });
          break;
        }
        settle(session.call('setAuth', auth, { continueTurn }), (r) => {
          const applied = typeof r?.applied === 'string' ? r.applied.slice(0, 40) : 'now';
          actionReply(sendLater, 'auth', msg, { auth, sessions: 1, applied: { [applied]: 1 } });
        }, (e) => actionReply(sendLater, 'auth', msg, { error: e.message }));
        break;
      }
      const saved = session ? null : mgr.findSaved(sessId);
      const st = (session ? session.getSettings() : saved?.settings)?.orchestration;
      if (st?.runId) {
        settle(Promise.resolve().then(() => bc.orchestration.setRunAuth(st.runId, auth, { continueTurn })),
          (r) => actionReply(sendLater, 'auth', msg, r), (e) => actionReply(sendLater, 'auth', msg, { error: e.message }));
        break;
      }
      actionResult(send, 'auth', msg, () => {
        if (session?.kind === 'sdk') {
          const { applied } = session.setAuth(auth, { continueTurn });
          return { auth, sessions: 1, applied: { [applied]: 1 } };
        }
        if (saved?.settings?.engine !== 'sdk') throw new Error('that Agent SDK session is not open');
        if (auth !== 'apikey' && auth !== 'subscription') throw new Error('auth must be "apikey" or "subscription"');
        const creds = caps.claudeCredentials(DATA_HOME);
        if (!(auth === 'apikey' ? creds.apiKey : creds.subscription)) throw new Error(auth === 'apikey' ? 'No Anthropic API key is stored: add one on the Models page.' : 'No Claude subscription is signed in: Sign in to Claude, in the dashboard header.');
        mgr.patchSavedSettings(sessId, (s) => ({ ...s, auth }));
        return { auth, sessions: 0, applied: { saved: 1 } };
      });
      break;
    }
    case 'cli:runAutoRefresh':
      // The orchestrator box's "Auto-refresh" toggle (orchestration.setRunAutoRefresh).
      actionResult(send, 'autoRefresh', msg, () => bc.orchestration.setRunAutoRefresh(String(msg.runId || ''), msg.autoRefresh === true));
      break;
    case 'cli:runGeminiWorkers':
      // The orchestrator box's "Gemini workers" switch (orchestration.setRunGeminiWorkers); the owner's alone.
      actionResult(send, 'geminiWorkers', msg, () => bc.orchestration.setRunGeminiWorkers(String(msg.runId || ''), msg.geminiWorkers === true));
      break;
    case 'cli:refreshOrchestrator':
      actionResult(send, 'refresh', msg, () => bc.orchestration.refreshOrchestrator(String(msg.runId || '')));
      break;
    case 'cli:resumeSaved':
      // A saved session (paused, interrupted or plain) with its own transcript;
      // a paused one is told to pick up from its folder.
      // A run worker goes through orchestration (its brief seeds a fresh start).
      // A conversation that can no longer be restored is started fresh from
      // the session's folder (result `fresh: true`).
      actionResult(send, 'resume', msg, () => {
        const id = String(msg.sessionId || '');
        if (mgr.findSaved(id)?.settings?.orchestration?.role === 'worker') return bc.orchestration.resumeSavedWorker(id);
        return bc.sessionControl.resumeSaved(id, { cols: msg.cols || 120, rows: msg.rows || 32 });
      });
      break;
    case 'cli:resumeRun':
      actionResult(send, 'resumeRun', msg, () => bc.orchestration.resumeRun(String(msg.runId || ''), { fresh: msg.fresh === true }));
      break;
    case 'cli:deleteRun':
      deleteRunAndReply(send, bc, msg);
      break;
    // --- Agent SDK panel ---
    case 'sdk:send': {
      // A refusal (not running, an image too large) comes back as an error
      // notice in the session's own event stream.
      const session = sdkSession(mgr, msg.sessId);
      try {
        const out = ownerSend(bc, session, String(msg.text || ''), { images: msg.images });
        if (out.how === 'external') {
          settle(out.done, null, (e) => sendNotice(sendLater, msg.sessId, `Not sent: ${e.message}`));
        } else if (out.how === 'queued-refresh') {
          const gist = out.text.trim().replace(/\s+/g, ' ');
          sendNotice(send, msg.sessId, `The orchestrator is being refreshed: your message${gist ? ` “${gist.length > 120 ? `${gist.slice(0, 120)}…` : gist}”` : ''} goes to the fresh orchestrator, which gets it first.${out.imagesDropped ? ' The image(s) were not kept: send them again once it is up.' : ''}`, 'info');
        }
      } catch (e) {
        sendNotice(send, msg.sessId, `Not sent: ${e.message}`);
      }
      break;
    }
    case 'sdk:interrupt': {
      const session = sdkSession(mgr, msg.sessId);
      if (session?.external) settle(session.call('interrupt'), null, (e) => sendNotice(sendLater, msg.sessId, `Not interrupted: ${e.message}`));
      else if (session) session.interrupt();
      break;
    }
    case 'sdk:setModel': {
      // The session persists its settings (manifest, saved entry) itself; a
      // run member's run.json follows through orchestration. The new model
      // reaches the panel as a status event; a refusal as an error notice.
      const live = msg.sessId ? mgr.getBySessId(String(msg.sessId)) : null;
      const session = sdkSession(mgr, msg.sessId);
      if (session?.external) {
        settle(session.call('setModel', msg.model), null, (e) => sendNotice(sendLater, msg.sessId, `Model not changed: ${e.message}`));
        break;
      }
      (async () => {
        try {
          if (!session) throw new Error(live ? 'not an Agent SDK session' : 'that Agent SDK session is not running');
          await session.setModel(msg.model);
        } catch (e) {
          try { sendNotice(send, msg.sessId, `Model not changed: ${e.message}`); } catch {}
          return;
        }
        try { bc.orchestration?.memberModelChanged(session, session.getSettings().model); } catch (e) {
          console.error(`[sdk:setModel] run record: ${e.message}`);
        }
      })();
      break;
    }
    case 'sdk:history': {
      // One page of one session ({ sessId }), or of every member of a run
      // ({ runId }). `limit`: envelopes per page (per member); `before`: the
      // cursor of the next older page (a run: { [sessId]: cursor }). The
      // reply's `from` echoes the cursor asked for (null: the newest page);
      // its `totals` are the whole session folder's, for the caption.
      const limit = msg.limit;
      if (msg.runId) {
        const run = bc.orchestration?.getRun(String(msg.runId));
        const d = run ? bc.orchestration.describeRun(run) : null;
        const ids = d ? [d.orchestratorSessId, ...d.workers.map(w => w.sessId)].filter(Boolean) : [];
        const cursors = msg.before && typeof msg.before === 'object' ? msg.before : {};
        send({
          type: 'sdk:history', runId: msg.runId,
          sessions: ids.map((id) => {
            const before = cursorOf(cursors[id]);
            return { sessId: id, from: before, ...historyOf(mgr, id, { limit, before }) };
          }),
        });
        break;
      }
      if (!UUID_RE.test(String(msg.sessId || ''))) break;
      const before = cursorOf(msg.before);
      const ext = sdkSession(mgr, msg.sessId);
      if (ext?.external) {
        // The adapter's page (awaited); its error as an empty page with `error`.
        const lim = Number(msg.limit);
        settle(ext.call('historyPage', { limit: Number.isFinite(lim) && lim > 0 ? Math.floor(lim) : undefined, before }),
          (page) => sendLater({ type: 'sdk:history', sessId: msg.sessId, from: before, ...pageOf(page) }),
          (e) => sendLater({ type: 'sdk:history', sessId: msg.sessId, from: before, events: [], hasMore: false, before: null, totals: null, error: e.message }));
        break;
      }
      send({ type: 'sdk:history', sessId: msg.sessId, from: before, ...historyOf(mgr, msg.sessId, { limit, before }) });
      break;
    }
    case 'sdk:todo': {
      if (!UUID_RE.test(String(msg.sessId || ''))) break;
      const dir = mgr.sessionDirOf(msg.sessId);
      const folder = dir ? folders.readFolder(dir) : null;
      let notes = '';
      if (dir) { try { notes = fs.readFileSync(path.join(dir, 'NOTES.md'), 'utf8'); } catch {} }
      send({
        type: 'sdk:todo', sessId: msg.sessId,
        rows: (folder?.items || []).map(i => ({ id: i.id, description: i.description, dependsOn: i.dependsOn, status: i.status })),
        // ARCHIVE.md: finished rows, shown collapsed below the open ones.
        ...(folder?.archived?.length ? { archived: folder.archived.map(i => ({ id: i.id, description: i.description, dependsOn: i.dependsOn, status: i.status })) } : {}),
        notes,
      });
      break;
    }
  }
}

function sdkSession(mgr, sessId) {
  const s = sessId ? mgr.getBySessId(String(sessId)) : null;
  return s && s.kind === 'sdk' ? s : null;
}

// One page of a session's transcript envelopes, live or saved (its folder
// outlives it): { events, hasMore, before, totals }. totals ({ costUsd,
// compactions }) covers the folder's whole transcript, every page.
function historyOf(mgr, sessId, { limit, before } = {}) {
  const live = sdkSession(mgr, sessId);
  if (live && !live.external) return live.historyPage({ limit, before });
  const dir = mgr.sessionDirOf(sessId);
  return dir ? { ...readTranscriptPage(dir, { sessId, limit, before }), totals: historyTotals(dir) }
    : { events: [], hasMore: false, before: null, totals: null };
}

// An external adapter's history page in the sdk:history reply's fields.
function pageOf(page) {
  return {
    events: Array.isArray(page?.events) ? page.events : [],
    hasMore: page?.hasMore === true,
    before: cursorOf(page?.before),
    totals: page?.totals && typeof page.totals === 'object' ? page.totals : null,
  };
}

// An external session's adapter call (a promise that also carries its sync
// throws): `ok` with the result, `fail` with an error, `ok` throwing included.
// Nothing escapes as an unhandled rejection.
function settle(promise, ok, fail) {
  promise.then((r) => { if (ok) ok(r); }).catch((e) => {
    try { fail(e); } catch (e2) { console.error(`[external session] reply failed: ${e2.message}`); }
  });
}

// A page cursor: a byte offset into the transcript, or null (the newest page).
function cursorOf(v) {
  const n = Number(v);
  return v != null && v !== '' && Number.isFinite(n) && n >= 0 ? Math.floor(n) : null;
}

function sendNotice(send, sessId, text, level = 'error') {
  send({ type: 'sdk:event', sessId: sessId || null, ts: Date.now(), ev: { platform: { kind: 'notice', level, text } } });
}

// Run one pause/resume action and answer the requester with its result or error.
function actionResult(send, action, msg, fn) {
  let out;
  try { out = { ...(fn() || {}) }; } catch (e) { out = { error: e.message }; }
  actionReply(send, action, msg, out);
}

function actionReply(send, action, msg, out) {
  send({ type: 'cli:actionResult', action, reqId: msg.reqId || null, tabId: msg.tabId || null, runId: msg.runId || null, sessionId: msg.sessionId || null, ...out });
}

module.exports = { PREFIXES, handleMessage, ownerSend };
