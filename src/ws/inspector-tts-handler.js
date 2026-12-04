// Dashboard socket messages of the Inspector's speech log (docs/inspector-tts.md):
//   inspector:tts:get | inspector:tts:clear
// Answered (and pushed on every change, throttled by the store) as one `inspector:tts` message:
// the entries, newest first, without audio; the audio itself comes from GET /api/inspector/tts/:id/audio.
// The store is `bc.inspectorTts` (server.js).

const PREFIXES = ['inspector:tts'];

function message(store) {
  return { type: 'inspector:tts', entries: store.list(), keepHours: store.keepHours() };
}

function create(bc) {
  return {
    onConnect(ws) {
      if (bc.inspectorTts) ws.send(JSON.stringify(message(bc.inspectorTts)));
    },
    handleMessage(ws, msg) {
      const store = bc.inspectorTts;
      if (!store) return;
      if (msg.type === 'inspector:tts:clear') store.clear();       // its change reaches every browser
      else if (msg.type === 'inspector:tts:get') ws.send(JSON.stringify(message(store)));
    },
  };
}

module.exports = { PREFIXES, message, create };
