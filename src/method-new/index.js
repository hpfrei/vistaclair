// The new session method; loaded by src/session-methods.js loadOwn
// (no shared file requires it).
const { tools, callTool } = require('./tool');

module.exports = { name: 'new', label: 'New', detail: 'Always an orchestrator run: never asks Simple or Orchestrator.', oneSessionKind: true, prefs: 'new', tools, callTool };
