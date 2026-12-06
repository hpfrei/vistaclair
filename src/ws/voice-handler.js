// Dashboard socket messages of the voice middleman (docs/voice-middleman.md):
//   voice:get | voice:on { sessId } | voice:off { sessId } | voice:bargein { sessId } | voice:text { sessId, text }
// The engine (src/voice/middleman.js) is `bc.voice`; its answers are voice:state /
// voice:lane / voice:say / voice:tick / voice:flush, sent by the engine itself; a refused
// voice:text is answered voice:error { sessId, error } to the sender.

const PREFIXES = ['voice:'];

function handleMessage(ws, msg, bc) {
  const voice = bc.voice;
  if (!voice) {
    ws.send(JSON.stringify({ type: 'voice:state', available: false, reason: 'Voice is not available on this server.', settings: { heartbeatSec: 60, questionGapMin: 5 }, sessions: [] }));
    return;
  }
  const sessId = typeof msg.sessId === 'string' ? msg.sessId.slice(0, 200) : '';
  switch (msg.type) {
    case 'voice:get': voice.trackSocket(ws); voice.sendState(ws); break;
    case 'voice:on': if (sessId) voice.turnOn(sessId, ws); break;
    case 'voice:off': if (sessId) voice.turnOff(sessId, 'owner'); break;
    case 'voice:bargein': if (sessId) voice.bargeIn(sessId); break;
    case 'voice:text':
      if (sessId) {
        Promise.resolve().then(() => voice.typed({ sessId, text: msg.text, via: 'dashboard' }))
          .catch((e) => { try { ws.send(JSON.stringify({ type: 'voice:error', sessId, error: e.message })); } catch {} });
      }
      break;
    default: break;
  }
}

module.exports = { PREFIXES, handleMessage };
