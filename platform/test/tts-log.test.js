// The Inspector's speech log, platform side (docs/inspector-tts.md): aiTts reports every call — success or failure,
// for every caller — through the ctx member `recordTts`; a missing or throwing member changes nothing; the voice
// middleman's calls (platformTools.speak) are marked. Stubbed fetch, fake ctx member, no network.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { makeAppsDir } = require('./helpers');
const appManager = require('../src/apps/app-manager');
const spendPolicy = require('../src/apps/spend-policy');
const spendLedger = require('../src/apps/spend-ledger');
const spendPricing = require('../src/apps/spend-pricing');
const deploymentMode = require('../src/apps/deployment-mode');
const { core } = require('../src/apps/core-services');
const media = require('../src/apps/ai-media');
const platformTools = require('../src/apps/platform-tools');
const platformSettings = require('../src/apps/platform-settings');

const appsDir = makeAppsDir({ 'tts-app': { capabilities: { audio: true } }, platform: { capabilities: { audio: true } } });
appManager.setAppsDir(appsDir);
platformSettings.init(appsDir);
const dataHome = fs.mkdtempSync(path.join(os.tmpdir(), 'vc-ttslog-'));
spendPolicy.init({ dataHome });
spendLedger.init({ dataHome });
deploymentMode.init({ hostConfig: { isSlave: () => false }, appManager: { list: () => [] } });
spendPolicy.saveHost({ mode: 'local' });
deploymentMode.invalidate();

const AUDIO = Buffer.from('ID3fake-audio-bytes');
const realFetch = global.fetch;
const realKey = core.resolveProviderKey;
const realRecord = core.recordTts;
let fetchMode = 'ok';
core.resolveProviderKey = (k) => (k === 'openai' || k === 'xai' ? 'key' : '');
global.fetch = async () => {
  await new Promise((r) => setTimeout(r, 15));
  if (fetchMode === 'fail') return { ok: false, status: 500, statusText: 'err', headers: new Map(), text: async () => 'provider exploded' };
  return { ok: true, status: 200, headers: new Map(), arrayBuffer: async () => AUDIO.buffer.slice(AUDIO.byteOffset, AUDIO.byteOffset + AUDIO.length) };
};
let reports = [];
test.beforeEach(() => { reports = []; fetchMode = 'ok'; core.recordTts = (entry, audio) => { reports.push({ entry, audio }); }; });
test.after(() => {
  global.fetch = realFetch; core.resolveProviderKey = realKey; core.recordTts = realRecord;
  fs.rmSync(appsDir, { recursive: true, force: true }); fs.rmSync(dataHome, { recursive: true, force: true });
});

test('a successful call reports one entry with text, model, voice, chars, request time, cost and the audio', async () => {
  const t0 = Date.now();
  const r = await media.aiTts('tts-app', { model: 'tts-1', input: 'Hello world', voice: 'nova' });
  assert.equal(reports.length, 1);
  const { entry: e, audio } = reports[0];
  assert.equal(e.app, 'tts-app');
  assert.equal(e.source, null);
  assert.equal(e.ok, true);
  assert.equal(e.error, null);
  assert.equal(e.text, 'Hello world');
  assert.equal(e.sentText, null);                 // nothing was rendered: the sent text equals the given one
  assert.equal(e.model, 'tts-1');
  assert.equal(e.provider, 'openai');
  assert.equal(e.voice, 'nova');
  assert.equal(e.format, 'mp3');
  assert.equal(e.mimeType, 'audio/mpeg');
  assert.equal(e.chars, 11);
  assert.ok(e.requestMs >= 10 && e.requestMs < 5000, String(e.requestMs));
  assert.ok(e.at >= t0 && e.at <= Date.now());
  // The price is the platform's own pricing function: 11 chars of tts-1 per 1,000.
  assert.equal(e.cost, spendPricing.price('ai.tts', 'tts-1', 11 / 1000).costUsd);
  assert.ok(e.cost > 0);
  assert.equal(e.audioBytes, AUDIO.length);
  assert.deepEqual(audio, AUDIO);
  assert.equal(Buffer.from(r.audio, 'base64').toString(), AUDIO.toString());   // the result is as before
});

test('with tags rendered, the text sent to the provider is reported next to the given text', async () => {
  const input = 'Na [sigh] <whisper>gut</whisper>.';
  await media.aiTts('tts-app', { model: 'tts-1', tags: true, input });
  const e = reports[0].entry;
  assert.equal(e.text, input);
  assert.equal(e.sentText, 'Na … gut.');
  assert.equal(e.chars, input.length);
});

test('an unpriced call reports no cost; a throwing price function changes nothing', async () => {
  const real = spendPricing.price;
  try {
    spendPricing.price = () => ({ costUsd: 0, priced: false, unit: 'kChars', rate: null });
    await media.aiTts('tts-app', { model: 'tts-1', input: 'x' });
    assert.equal(reports[0].entry.cost, null);
    spendPricing.price = () => { throw new Error('no table'); };
    const r = await media.aiTts('tts-app', { model: 'tts-1', input: 'x' });
    assert.ok(r.audio);
    assert.equal(reports[1].entry.cost, null);
  } finally { spendPricing.price = real; }
});

test('a failed call reports the error and no audio', async () => {
  fetchMode = 'fail';
  await assert.rejects(media.aiTts('tts-app', { model: 'tts-1', input: 'Hello' }), /TTS failed \(500\): provider exploded/);
  assert.equal(reports.length, 1);
  const { entry: e, audio } = reports[0];
  assert.equal(e.ok, false);
  assert.match(e.error, /TTS failed \(500\): provider exploded/);
  assert.equal(e.text, 'Hello');
  assert.equal(e.model, 'tts-1');
  assert.equal(e.cost, null);
  assert.equal(e.audioBytes, null);
  assert.equal(audio, null);
  assert.ok(e.requestMs >= 0);
});

test('a refusal before any provider call is reported too', async () => {
  await assert.rejects(media.aiTts('tts-app', { model: 'tts-1' }), /input text is required/);
  assert.equal(reports.length, 1);
  assert.equal(reports[0].entry.ok, false);
  assert.match(reports[0].entry.error, /input text is required/);
});

test('a throwing ctx member changes neither the result nor the error', async () => {
  core.recordTts = () => { throw new Error('log disk is on fire'); };
  const r = await media.aiTts('tts-app', { model: 'tts-1', input: 'Hello' });
  assert.equal(Buffer.from(r.audio, 'base64').toString(), AUDIO.toString());
  fetchMode = 'fail';
  await assert.rejects(media.aiTts('tts-app', { model: 'tts-1', input: 'Hello' }), /TTS failed \(500\)/);
  core.recordTts = () => Promise.reject(new Error('async failure'));
  fetchMode = 'ok';
  await media.aiTts('tts-app', { model: 'tts-1', input: 'Hello' });
  await new Promise((r) => setImmediate(r));   // no unhandled rejection
});

test('an absent ctx member (runner, older core) logs nothing and changes nothing', async () => {
  core.recordTts = null;
  const r = await media.aiTts('tts-app', { model: 'tts-1', input: 'Hello' });
  assert.equal(Buffer.from(r.audio, 'base64').toString(), AUDIO.toString());
  assert.equal(reports.length, 0);
});

test('the result has the same shape as before, plus costUsd and licence', async () => {
  const r = await media.aiTts('tts-app', { model: 'tts-1', input: 'Hello', voice: 'nova' });
  assert.deepEqual(Object.keys(r).sort(), ['audio', 'costUsd', 'dataUri', 'format', 'instanceId', 'licence', 'mimeType', 'model', 'provider', 'voice']);
});

test('a call from platformTools.speak is marked as the voice middleman\'s; an app\'s is not', async () => {
  await platformTools.speak('Spoken by the middleman');
  await media.aiTts('tts-app', { input: 'An app speaking' });
  assert.equal(reports.length, 2);
  assert.equal(reports[0].entry.app, 'platform');
  assert.equal(reports[0].entry.source, 'voice middleman');
  assert.equal(reports[0].entry.text, 'Spoken by the middleman');
  assert.equal(reports[1].entry.source, null);
  // An app cannot name its own source: a plain `source` param is not read.
  await media.aiTts('tts-app', { input: 'spoof', source: 'voice middleman', _source: 'voice middleman' });
  assert.equal(reports[2].entry.source, null);
});

test('a long text is clipped in the report only', async () => {
  const long = 'a'.repeat(4096);
  const r = await media.aiTts('tts-app', { model: 'tts-1', input: long });
  assert.equal(reports[0].entry.text.length, 4000);
  assert.equal(reports[0].entry.chars, 4096);
  assert.ok(r.audio);
});

test('the middleman\'s tagged text reaches the log with its tags (native-tag model: nothing is rendered)', async (t) => {
  const before = platformSettings.get('mediaDefaults') || '';
  platformSettings.set('mediaDefaults', { 'ai.tts': { model: 'xai-tts', voice: 'rex' } });
  t.after(() => platformSettings.set('mediaDefaults', before));
  const text = '[sigh] Fine. <whisper>Sent.</whisper>';
  await platformTools.speak(text, { tags: true });
  assert.equal(reports.length, 1);
  assert.equal(reports[0].entry.source, 'voice middleman');
  assert.equal(reports[0].entry.model, 'xai-tts', 'the default model of this test is the native-tag one');
  assert.equal(reports[0].entry.text, text, 'the log holds what the caller gave, tags included');
  assert.equal(reports[0].entry.sentText, null);
});
