'use strict';
// descriptor.platformTools — what core's dashboard calls for voice input
// (core src/session-uploads.js → addons.platformTools()):
//   putArtifact(buffer, { mime, name }) → { uri }   an owner artifact, producer { platform: 'dashboard', tool: 'voice-input' }
//   call(tool, args) → MCP result                    a platform-pack tool, through callAppToolHandler
//   speak(text, { meterKey }) → { audio, mimeType, model, voice }          the platform TTS default, mp3
//   fastPrompt({ system, message, meterKey }) → { json, text, usage }       one haiku turn, no tools, JSON expected
// Narrow on purpose: core names tools as `platform__<tool>`; only the tools in
// CALLABLE are reachable. The call is the owner's dashboard acting as the
// platform ({ type: 'platform' }, the caller of the platform pack's other
// owner-side calls), so the choke point's authorization, the audit and the
// platform spend policy apply as for any tool call.
// speak and fastPrompt are NOT broker tools (not in CALLABLE): they call the
// app bridge as app 'platform', so the ai.tts / ai.prompt spend gate applies.
// A spend refusal is not caught: the SpendError (name 'SpendError', `.code`)
// rejects the promise, so the caller tells it from a failure by its code.

const CALLABLE = new Set(['audio_transcribe']);
const PLATFORM_APP = '__platform__';
const PREFIX = 'platform__';

async function putArtifact(buffer, { mime, name } = {}) {
  const art = require('./app-artifacts');
  const view = await art.putPlatform(buffer, { mime, name }, { producer: { platform: 'dashboard', tool: 'voice-input' } });
  return { uri: view.uri };
}

async function call(tool, args) {
  const short = typeof tool === 'string' && tool.startsWith(PREFIX) ? tool.slice(PREFIX.length) : null;
  if (!short || !CALLABLE.has(short)) throw new Error(`platform tool "${tool}" is not available to the dashboard`);
  return require('./app-tools').callAppToolHandler(PLATFORM_APP, short, args || {}, { type: 'platform' });
}

// meterKey is accepted for the caller's symmetry; ai.tts has no meter key param.
async function speak(text) {
  const appBridge = require('./app-bridge');
  // Model and voice are the platform TTS default (Setup → AI Config).
  const r = await appBridge.aiTts('platform', { input: String(text || '').slice(0, 4000), format: 'mp3' });
  return { audio: r.audio, mimeType: r.mimeType || 'audio/mpeg', model: r.model, voice: r.voice };
}

async function fastPrompt({ system, message, meterKey } = {}) {
  const appBridge = require('./app-bridge');
  const appsDir = require('./app-manager').APPS_DIR;
  const out = await appBridge.aiPrompt('platform', appsDir, {
    model: 'haiku',
    allowedTools: [], // a pure text turn: no tool can act on the owner's behalf
    expectJson: true,
    systemPrompt: system,
    message,
    meterKey,
  });
  return { json: out.json === undefined ? null : out.json, text: out.text, usage: out.usage };
}

module.exports = { putArtifact, call, speak, fastPrompt, CALLABLE };
