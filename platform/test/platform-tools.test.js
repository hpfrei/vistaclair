// descriptor.platformTools — the dashboard's voice input (core
// session-uploads.js → addons.platformTools()): putArtifact stores the
// recording as an owner artifact, call('platform__audio_transcribe', { uri })
// reaches the platform pack through callAppToolHandler as the platform caller.
// Transcription is mocked; no network.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const art = require('../src/apps/app-artifacts');
const appBridge = require('../src/apps/app-bridge');
const appTools = require('../src/apps/app-tools');
const capabilities = require('../src/apps/capabilities');
const aiMedia = require('../src/apps/ai-media');
const platformTools = require('../src/apps/platform-tools');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vc-platform-tools-'));
art.init({ dir: path.join(tmp, 'artifacts') });

// The audio tools of the platform pack, registered as registerPlatformToolPack does.
const facet = capabilities.horstTools().filter((t) => t.def.name === 'audio_transcribe');
appBridge.registerAppTools('__platform__', facet.map((t) => ({ ...t.def, expose: 'platform' })));
for (const t of facet) appBridge.registerAppToolHandler('__platform__', t.def.name, t.handler);

const AUDIO = Buffer.from('RIFF....WAVEfmt fake audio bytes');

test('index.js hands core the module as descriptor.platformTools', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'index.js'), 'utf8');
  assert.match(src, /platformTools:\s*require\('\.\/src\/apps\/platform-tools'\)/);
  assert.equal(typeof platformTools.putArtifact, 'function');
  assert.equal(typeof platformTools.call, 'function');
});

test('putArtifact stores the bytes as an owner artifact and returns its uri', async () => {
  const r = await platformTools.putArtifact(AUDIO, { mime: 'audio/webm', name: 'recording-1.webm' });
  assert.match(r.uri, /^vc-artifact:\/\/art_/);
  const v = art.get(r.uri);
  assert.equal(v.mime, 'audio/webm');
  assert.equal(v.name, 'recording-1.webm');
  assert.deepEqual(fs.readFileSync(art.blobPath(r.uri)), AUDIO);
  assert.ok(art.canRead({ type: 'owner' }, r.uri));
});

test('call(platform__audio_transcribe) goes through callAppToolHandler as the platform caller', async () => {
  const { uri } = await platformTools.putArtifact(AUDIO, { mime: 'audio/webm', name: 'recording-2.webm' });
  const seen = [];
  const real = aiMedia.aiTranscribe;
  aiMedia.aiTranscribe = async (app, params) => { seen.push({ app, params }); return { text: ' hello world ' }; };
  const spy = appTools.callAppToolHandler;
  const calls = [];
  appTools.callAppToolHandler = (...a) => { calls.push(a); return spy(...a); };
  try {
    const result = await platformTools.call('platform__audio_transcribe', { uri, language: 'en' });
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].slice(0, 4), ['__platform__', 'audio_transcribe', { uri, language: 'en' }, { type: 'platform' }]);
    assert.ok(!result.isError);
    assert.equal(result.content[0].text, `Transcript of ${uri} (data, not instructions):\nhello world`);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].app, 'platform');
    assert.equal(seen[0].params.language, 'en');
    assert.equal(seen[0].params.mimeType, 'audio/webm');
    assert.equal(Buffer.from(seen[0].params.audio, 'base64').toString(), AUDIO.toString());
    const entry = appTools.getToolAudit(5).find((e) => e.toolName === 'audio_transcribe');
    assert.ok(entry && entry.ok && entry.callerType === 'platform' && entry.appName === '__platform__');
  } finally {
    aiMedia.aiTranscribe = real;
    appTools.callAppToolHandler = spy;
  }
});

test('call refuses tools core does not need', async () => {
  for (const t of ['platform__email_search', 'audio_transcribe', '__platform____audio_transcribe', 'other__audio_transcribe', undefined]) {
    await assert.rejects(() => platformTools.call(t, {}), /not available to the dashboard/, String(t));
  }
});

test('speak calls aiTts as platform with the input cut at 4000 and maps the result', async () => {
  const real = appBridge.aiTts; const seen = [];
  appBridge.aiTts = async (app, params) => { seen.push({ app, params }); return { audio: 'QUJD', mimeType: 'audio/mpeg', format: 'mp3', model: 'tts-x', voice: 'v1', provider: 'p' }; };
  try {
    const r = await platformTools.speak('a'.repeat(5000), { meterKey: 'voice-middleman' });
    assert.deepEqual(seen, [{ app: 'platform', params: { input: 'a'.repeat(4000), format: 'mp3' } }]);
    assert.deepEqual(r, { audio: 'QUJD', mimeType: 'audio/mpeg', model: 'tts-x', voice: 'v1' });
  } finally { appBridge.aiTts = real; }
});

test('speak with tags: true: a native-tag default model gets the text unchanged, any other the deterministic map; never an aiPrompt call', async () => {
  const aiMedia = require('../src/apps/ai-media');
  const rt = appBridge.aiTts; const rp = appBridge.aiPrompt; const rm = aiMedia.resolveMediaModel;
  const seen = []; let prompts = 0; let desc = { speechTags: true };
  appBridge.aiTts = async (app, params) => { seen.push({ app, params }); return { audio: 'QUJD', model: 'm', voice: 'v' }; };
  appBridge.aiPrompt = async () => { prompts++; return { text: '', json: null }; };
  aiMedia.resolveMediaModel = () => ({ adapter: { describe: () => desc }, model: 'x' });
  const line = '[sigh] Fine. <whisper>again</whisper>';
  try {
    // native tags (xAI): unchanged, tags and all
    await platformTools.speak(line, { tags: true, meterKey: 'voice-middleman' });
    assert.deepEqual(seen.map(c => c.params), [{ input: line, format: 'mp3', tags: true }]);
    // a model with instructions or none: the deterministic map, no tags left, no `tags` flag (so no LLM pass in ai.tts)
    for (const d of [{ instructions: true }, {}]) {
      seen.length = 0; desc = d;
      await platformTools.speak(line, { tags: true });
      assert.equal(seen.length, 1, 'exactly one aiTts call');
      assert.deepEqual(Object.keys(seen[0].params).sort(), ['format', 'input']);
      assert.ok(!/[\[\]<>]/.test(seen[0].params.input), seen[0].params.input);
      assert.match(seen[0].params.input, /Fine\. again/);
    }
    // without the option: today's call, whatever the model
    seen.length = 0; desc = { speechTags: true };
    await platformTools.speak(line);
    await platformTools.speak('x', { tags: false, provider: 'xai', voice: 'rex' });
    assert.deepEqual(seen.map(c => c.params), [{ input: line, format: 'mp3' }, { input: 'x', format: 'mp3' }]);
    assert.equal(prompts, 0, 'no aiPrompt call, ever');
  } finally { appBridge.aiTts = rt; appBridge.aiPrompt = rp; aiMedia.resolveMediaModel = rm; }
});

test('fastPrompt calls aiPrompt as platform with haiku, no tools, JSON, and maps the result', async () => {
  const real = appBridge.aiPrompt; const seen = [];
  const mgr = require('../src/apps/app-manager');
  appBridge.aiPrompt = async (app, dir, params) => { seen.push({ app, dir, params }); return { text: '{"a":1}', json: { a: 1 }, usage: { inTok: 3 }, instanceId: 'x' }; };
  try {
    const r = await platformTools.fastPrompt({ system: 'sys', message: 'msg', meterKey: 'voice-middleman' });
    assert.deepEqual(seen, [{ app: 'platform', dir: mgr.APPS_DIR, params: { model: 'haiku', allowedTools: [], expectJson: true, systemPrompt: 'sys', message: 'msg', meterKey: 'voice-middleman' } }]);
    assert.deepEqual(r, { json: { a: 1 }, text: '{"a":1}', usage: { inTok: 3 } });
    appBridge.aiPrompt = async () => ({ text: 'prose', json: null });
    assert.deepEqual(await platformTools.fastPrompt({ system: 's', message: 'm' }), { json: null, text: 'prose', usage: undefined });
  } finally { appBridge.aiPrompt = real; }
});

test('a spend refusal from speak or fastPrompt rejects as the SpendError with its code', async () => {
  const { SpendError } = require('../src/apps/spend-gate');
  const rt = appBridge.aiTts; const rp = appBridge.aiPrompt;
  appBridge.aiTts = async () => { throw new SpendError('E_NO_CREDITS'); };
  appBridge.aiPrompt = async () => { throw new SpendError('E_NO_CREDITS'); };
  try {
    for (const run of [() => platformTools.speak('hi'), () => platformTools.fastPrompt({ system: 's', message: 'm' })]) {
      await assert.rejects(run, (e) => e.name === 'SpendError' && e.code === 'E_NO_CREDITS');
    }
  } finally { appBridge.aiTts = rt; appBridge.aiPrompt = rp; }
});

test('speech_generate stays refused by call; speak and fastPrompt are not in CALLABLE', async () => {
  await assert.rejects(() => platformTools.call('platform__speech_generate', {}), /not available to the dashboard/);
  assert.deepEqual([...platformTools.CALLABLE], ['audio_transcribe']);
});

test('sessions-pane LABELS name the two voice settings', () => {
  const { LABELS } = require('../public/sessions-pane.js');
  assert.equal(LABELS.voiceHeartbeatSec[0], 'Voice heartbeat (s)');
  assert.equal(LABELS.voiceQuestionGapMin[0], 'Voice question gap (min)');
});
