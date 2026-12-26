// Third review of the helper: only the faults that can bill twice or print the key.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const Fake = require('./fake-signspeak.js');
const P = require('./proxy.js');

const KEY = 's8k_sk_test_only_not_a_real_key_0123456789';
const VIDEO = Buffer.from('not really a video, just bytes for the stand-in');
const LESSON = Fake.keyOf(VIDEO);
const fast = { pollMs: 2, timeoutMs: 2000, deleteTries: 3, deleteWaitMs: 1 };
const posts = (fake, p) => fake.calls.filter((c) => c.method === 'POST' && c.path === p).length;
const tmpState = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'iris5-proxy-')), 'state.json');

test('P1-2 a running job is never canceled at the deadline; asking again picks it up', async () => {
  const stateFile = tmpState();
  const script = { jobDoneAfter: Infinity };
  const fake = await Fake.start({ key: KEY, script });
  try {
    // Long enough to get past upload and create even on a busy machine; the job itself never finishes.
    await assert.rejects(P.translate({ base: fake.base, key: KEY, bytes: VIDEO, lessonId: LESSON, stateFile, ...fast, timeoutMs: 500 }), (e) => e.code === 'timeout');
    assert.equal([...fake.jobs.values()][0]?.status, 'in_progress');
    assert.ok(!fake.calls.some((c) => c.path.endsWith('/cancel')));
    script.jobDoneAfter = 0;
    const out = await P.translate({ base: fake.base, key: KEY, bytes: VIDEO, lessonId: LESSON, stateFile, ...fast });
    assert.equal(out.receipt.status, 'completed');
    assert.equal(fake.jobs.size, 1);
    assert.equal(posts(fake, '/v1/files'), 1);
  } finally { await fake.close(); }
});

test('P1-1 an unconfirmed create is never replaced by a new paid job', async () => {
  for (const replay of [404, 422]) {
    const stateFile = tmpState();
    const script = { dropCreateReply: 3 };
    const fake = await Fake.start({ key: KEY, script });
    try {
      await assert.rejects(P.translate({ base: fake.base, key: KEY, bytes: VIDEO, lessonId: LESSON, stateFile, ...fast, timeoutMs: 2000, requestMs: 200 }));
      script.dropCreateReply = 0;
      script['POST /v1/sign/translations'] = () => ({ status: replay, body: { error: { type: 'invalid_request_error', code: 'x', message: 'x' }, request_id: 'r' } });
      for (let i = 0; i < 2; i++) {
        await assert.rejects(P.translate({ base: fake.base, key: KEY, bytes: VIDEO, lessonId: LESSON, stateFile, ...fast }), (e) => e.code === 'cannot_confirm', String(replay));
      }
      assert.equal(posts(fake, '/v1/files'), 1, String(replay));
      assert.equal(fake.jobs.size, 1);
    } finally { await fake.close(); }
  }
});

test('P1-3 a list entry without segments is checked by id, not taken as expired', async () => {
  const fake = await Fake.start({ key: KEY, script: { listDrop: ['segments'] } });
  try {
    fake.jobs.set('slrtx_seed1', { id: 'slrtx_seed1', object: 'sign.translation', model: 'iris.5.glance', status: 'completed', created_at: 1, metadata: { lesson_id: LESSON }, segments: [{ id: 'seg_a', start: 0, end: 1, text: 'hi' }], text: 'hi', usage: { input_seconds: 1 }, polls: 0 });
    const out = await P.translate({ base: fake.base, key: KEY, bytes: VIDEO, lessonId: LESSON, ...fast });
    assert.equal(out.receipt.id, 'slrtx_seed1');
    assert.equal(posts(fake, '/v1/files'), 0);
  } finally { await fake.close(); }
});

test('P1-3 a broken list entry blocks a new paid job', async () => {
  const fake = await Fake.start({ key: KEY, script: { listBody: '{"object":"list","data":[null],"has_more":false}' } });
  try {
    await assert.rejects(P.translate({ base: fake.base, key: KEY, bytes: VIDEO, lessonId: LESSON, ...fast }), (e) => e.code === 'cannot_check');
    assert.equal(posts(fake, '/v1/files'), 0);
  } finally { await fake.close(); }
});

test('P1-5 start-up logs only known codes, never an upstream one', async () => {
  const echoed = 's8k_sk_abcdef0123456789abcdef01234567';
  const fake = await Fake.start({ key: KEY, script: { 'GET /v1/files': () => ({ status: 500, body: { error: { type: 'api_error', code: echoed, message: 'x' }, request_id: 'r' } }) } });
  const lines = [];
  // A port the system says is free; a fixed one can belong to another program's connection.
  const lockPort = await new Promise((resolve) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); }); });
  let h;
  try {
    h = await P.startHelper({ base: fake.base, key: KEY, root: __dirname, stateFile: tmpState(), port: 0, lockPort, log: (s) => lines.push(s), sweep: true, ...fast });
    assert.ok(lines.length && lines.every((l) => !l.includes(echoed)), lines.join('\n'));
    assert.ok(lines.some((l) => l.includes('upstream_error')));
  } finally { await h?.close(); await fake.close(); }
});
