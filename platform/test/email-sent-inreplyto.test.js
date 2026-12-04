// `email.sent({ inReplyTo })` and `email.repliedTo` against a stubbed pool.
//
// The Sent-folder half of listSent filtered on threadId/subject only, so a
// caller holding just `inReplyTo` got every recent Sent row back and "was this
// answered?" came out yes for any mail. The folder rows keep their raw headers,
// so the reply is matched on its In-Reply-To header. repliedTo used to cut the
// id list at 500 without saying so.
const test = require('node:test');
const assert = require('node:assert/strict');

const appDb = require('../src/apps/app-db');
const emailEngine = require('../src/apps/email-engine');

const ACCOUNT = 'me@example.com';
const hdr = (o) => Object.entries(o).map(([name, value]) => ({ name, value }));

function folderRow(uid, subject, headers, date) {
  return {
    uid, account: ACCOUNT, thread_id: `t-${uid}`, message_id: `<sent-${uid}@example.com>`,
    sender: ACCOUNT, recipient: 'her@example.com', cc: null, subject, snippet: '',
    date, folder: 'Sent', headers: JSON.stringify(headers), attachment_meta: '[]', label_ids: '[]',
  };
}

const FOLDER = [
  folderRow('1', 'Re: Quarterly numbers', hdr({ 'In-Reply-To': '<parent@mail.example>', References: '<root@x> <parent@mail.example>' }), '2026-03-02T09:00:00Z'),
  folderRow('2', 'Lunch?', hdr({ 'in-reply-to': '<other@mail.example>' }), '2026-03-03T09:00:00Z'),
  folderRow('3', 'Fresh mail, no parent', hdr({ Subject: 'x' }), '2026-03-04T09:00:00Z'),
];

// Log table and synced mail table as two arrays; the pool answers each query by
// the table it reads, and applies the one folder predicate the engine sends.
async function withStore({ log = [], folder = [], onSent = () => {} }, fn) {
  const prevPool = appDb.getPool;
  appDb.getPool = () => ({
    getConnection: async () => ({
      query: async (q, params = []) => {
        if (/^USE /.test(q)) return [];
        if (/FROM platform_email_sent\s+WHERE account = \? AND in_reply_to IN/.test(q)) {
          return onSent(q, params);
        }
        if (/FROM platform_email_sent/.test(q)) return log;
        if (/FROM platform_emails/.test(q)) {
          let rows = folder;
          if (/e\.thread_id = \?/.test(q)) rows = rows.filter((r) => params.includes(r.thread_id));
          return rows;
        }
        throw new Error(`unexpected query: ${q.slice(0, 60)}`);
      },
      release() {},
    }),
  });
  try { return await fn(); } finally { appDb.getPool = prevPool; }
}

test('sent({ inReplyTo }) with no subject/threadId returns only the matching reply', async () => {
  await withStore({ folder: FOLDER }, async () => {
    const { sent, total } = await emailEngine.listSent({ account: ACCOUNT, inReplyTo: '<parent@mail.example>' });
    assert.deepEqual(sent.map((s) => s.uid), ['1']);
    assert.equal(total, 1);
    assert.equal(sent[0].via, 'folder');
  });
});

test('the match is on the bare id, whether or not the caller brackets it', async () => {
  await withStore({ folder: FOLDER }, async () => {
    const { sent } = await emailEngine.listSent({ account: ACCOUNT, inReplyTo: 'other@mail.example' });
    assert.deepEqual(sent.map((s) => s.uid), ['2']);
  });
});

test('an id nothing answered gives an empty list, not the whole Sent folder', async () => {
  await withStore({ folder: FOLDER }, async () => {
    const { sent } = await emailEngine.listSent({ account: ACCOUNT, inReplyTo: '<nobody@mail.example>' });
    assert.deepEqual(sent, []);
  });
});

test('no filter at all stays a plain recent-sent call', async () => {
  await withStore({ folder: FOLDER }, async () => {
    const { sent } = await emailEngine.listSent({ account: ACCOUNT });
    assert.equal(sent.length, 3);
  });
});

test('with a threadId in the call, the old thread narrowing is unchanged', async () => {
  await withStore({ folder: FOLDER }, async () => {
    const { sent } = await emailEngine.listSent({ account: ACCOUNT, threadId: 't-2', inReplyTo: '<parent@mail.example>' });
    assert.deepEqual(sent.map((s) => s.uid), ['2']);
  });
});

test('repliedTo with 1200 ids answers the ones beyond the first 500', async () => {
  const ids = Array.from({ length: 1200 }, (_, i) => `<m${i}@x>`);
  const answered = new Set([ids[3], ids[700], ids[1199]]);
  const sizes = [];
  await withStore({
    onSent: (q, params) => {
      const chunk = params.slice(1);
      sizes.push(chunk.length);
      return chunk.filter((id) => answered.has(id)).map((id) => ({ in_reply_to: id, last_sent: new Date('2026-04-01T00:00:00Z') }));
    },
  }, async () => {
    const out = await emailEngine.repliedTo({ account: ACCOUNT, messageIds: ids });
    assert.deepEqual(Object.keys(out).sort(), [...answered].sort());
    assert.equal(out[ids[1199]], '2026-04-01T00:00:00.000Z');
    assert.deepEqual(sizes, [500, 500, 200]);
  });
});
