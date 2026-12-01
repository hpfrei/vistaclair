// The new session method; loaded by src/session-methods.js loadOwn
// (no shared file requires it).
const { tools, callTool } = require('./tool');
const cards = require('./cards');
const { launchParams, launchFields, launchState } = require('./launch');
const { workerPrompt } = require('./prompt');
const { checkReport, editDecision } = require('./rules');
const { runView, ownerAction, stateRefs, panes } = require('./view');
const { handover, seedState, recapState, eventsHint, workerPause, sessionFlags } = require('./handover');

module.exports = {
  name: 'new',
  label: 'New',
  detail: 'Always an orchestrator run: never asks Simple or Orchestrator.',
  oneSessionKind: true,
  prefs: 'new',
  tools,
  callTool,
  orchestratorCard: cards.orchestratorCard,
  agyOrchestrator: cards.agyOrchestratorNote,
  workerCard: cards.workerCard,
  launchParams,
  launchFields,
  launchState,
  workerPrompt,
  checkReport,
  editDecision,
  handover,
  seedState,
  recapState,
  eventsHint,
  workerPause,
  sessionFlags,
  runView,
  ownerAction,
  stateRefs,
  panes,
};
