// Faults found reviewing the helper (B1-B7), each reproduced against the stand-in.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Fake = require('./fake-signspeak.js');
const P = require('./proxy.js');
const C = require('./translate.js');

const KEY = 's8k_sk_test_only_not_a_real_key_0123456789';
const VIDEO = Buffer.from('not really a video, just bytes for the stand-in');
const LESSON = Fake.keyOf(VIDEO);
const fast = { pollMs: 2, timeoutMs: 2000, deleteTries: 3, deleteWaitMs: 1 };
const err = (status, code) => ({ status, body: { error: { type: 'api_error', code, message: code }, request_id: 'r' } });
const state = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));

function tmpState() {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'iris5-proxy-')), 'pending.json');
}
function paths(fake) {
  return fake.calls.map((c) => `${c.method} ${c.path.replace(/(file|slrtx)_fake\d+/, ':id')}`);
}

test('B1 the key is trimmed, the base is fixed, and a key with spaces is refused', () => {
  assert.equal(P.configFromEnv({ SIGNSPEAK_API_KEY: ` ${KEY} \n` }).key, KEY);
  assert.equal(P.configFromEnv({ SIGNSPEAK_API_KEY: KEY, SIGNSPEAK_API_BASE: 'http://127.0.0.1:9/v1' }).base, 'https://api.sign-speak.com/v1');
  assert.throws(() => P.createServer({ base: 'http://x', key: `${KEY} `, root: __dirname }));
});

test('B1 an odd file id is never used or written down', async () => {
  const stateFile = tmpState();
  const fake = await Fake.start({ key: KEY, script: { fileId: `file_${KEY}` } });
  try {
    await assert.rejects(P.translate({ base: fake.base, key: KEY, bytes: VIDEO, lessonId: LESSON, stateFile, ...fast }), (e) => e.code === 'bad_upstream' && !e.message.includes(KEY));
    assert.ok(!fs.existsSync(stateFile) || !fs.readFileSync(stateFile, 'utf8').includes(KEY));
    assert.ok(!paths(fake).some((p) => p.startsWith('GET /v1/files/')));
  } finally { await fake.close(); }
});

test('B2 the upload is written down before the first status check and kept until delete says deleted', async () => {
  const stateFile = tmpState();
  let seen = null;
  const fake = await Fake.start({
    key: KEY,
    script: {
      'GET /v1/files/:id': () => { seen ??= fs.existsSync(stateFile) ? fs.readFileSync(stateFile, 'utf8') : ''; return null; },
      'DELETE /v1/files/:id': (call) => ({ status: 200, body: { id: call.path.split('/').pop(), object: 'file', deleted: false } }),
    },
  });
  try {
    const out = await P.translate({ base: fake.base, key: KEY, bytes: VIDEO, lessonId: LESSON, stateFile, ...fast });
    assert.match(seen, /file_fake/);
    assert.equal(out.fileDeleted, false);
    assert.equal(state(stateFile).pending.length, 1);
  } finally { await fake.close(); }
});

test('B2 if the upload cannot be written down, nothing is billed and the upload is deleted', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'iris5-proxy-'));
  const fake = await Fake.start({ key: KEY });
  try {
    await assert.rejects(P.translate({ base: fake.base, key: KEY, bytes: VIDEO, lessonId: LESSON, stateFile: dir, ...fast }), (e) => e.code === 'state');
    assert.ok(!paths(fake).includes('POST /v1/sign/translations'));
    assert.equal(fake.files.size, 0);
  } finally { await fake.close(); }
});

test('B2 a start-up sweep deletes uploads this key still holds, even ones never written down', async () => {
  const stateFile = tmpState();
  const fake = await Fake.start({ key: KEY });
  try {
    for (let i = 0; i < 3; i++) fake.files.set(`file_lost${i}`, { id: `file_lost${i}`, object: 'file', bytes: 1, status: 'ready', purpose: 'input', created_at: 1 });
    await P.retryPending({ base: fake.base, key: KEY, stateFile, sweep: true, ...fast });
    assert.equal(fake.files.size, 0);
  } finally { await fake.close(); }
});

test('B3 a damaged or odd state file is kept aside, not overwritten, and start-up does not crash', async () => {
  const fake = await Fake.start({ key: KEY });
  try {
    for (const bad of ['{oops', 'null', '{}', '[1,2]']) {
      const stateFile = tmpState();
      fs.writeFileSync(stateFile, bad);
      await P.retryPending({ base: fake.base, key: KEY, stateFile, ...fast });
      const kept = fs.readdirSync(path.dirname(stateFile)).filter((n) => n.includes('damaged'));
      assert.equal(kept.length, 1, bad);
      assert.equal(fs.readFileSync(path.join(path.dirname(stateFile), kept[0]), 'utf8'), bad);
    }
  } finally { await fake.close(); }
});

test('B3 uploads waiting for delete are kept per API address', async () => {
  const stateFile = tmpState();
  fs.writeFileSync(stateFile, JSON.stringify({ pending: [{ owner: 'someone', base: 'https://elsewhere.example/v1', id: 'file_other1' }], jobs: {} }));
  const fake = await Fake.start({ key: KEY });
  try {
    await P.retryPending({ base: fake.base, key: KEY, stateFile, ...fast });
    assert.deepEqual(state(stateFile).pending, [{ owner: 'someone', base: 'https://elsewhere.example/v1', id: 'file_other1' }]);
    assert.ok(!paths(fake).some((p) => p.startsWith('DELETE')));
  } finally { await fake.close(); }
});

test('B4 a file that turns ready after the deadline is not translated', async () => {
  let first = true;
  const fake = await Fake.start({ key: KEY, script: { fileReadyAfter: 1, 'GET /v1/files/:id': () => (first ? ((first = false), { ...err(429, 'rate_limited'), headers: { 'retry-after': '1' } }) : null) } });
  try {
    await assert.rejects(P.translate({ base: fake.base, key: KEY, bytes: VIDEO, lessonId: LESSON, ...fast, timeoutMs: 400 }), (e) => e.code === 'timeout');
    assert.ok(!paths(fake).includes('POST /v1/sign/translations'));
  } finally { await fake.close(); }
});

test('B4 a job that could not be canceled is picked up again instead of paying twice', async () => {
  const stateFile = tmpState();
  const script = { jobDoneAfter: Infinity, 'POST /v1/sign/translations/:id/cancel': () => err(503, 'unavailable') };
  const fake = await Fake.start({ key: KEY, script });
  try {
    await assert.rejects(P.translate({ base: fake.base, key: KEY, bytes: VIDEO, lessonId: LESSON, stateFile, ...fast, timeoutMs: 400 }), (e) => e.code === 'timeout');
    script.jobDoneAfter = 0;
    const before = fake.calls.length;
    const out = await P.translate({ base: fake.base, key: KEY, bytes: VIDEO, lessonId: LESSON, stateFile, ...fast });
    assert.equal(out.receipt.status, 'completed');
    const again = fake.calls.slice(before).map((c) => `${c.method} ${c.path.replace(/(file|slrtx)_fake\d+/, ':id')}`);
    assert.ok(!again.includes('POST /v1/files') && !again.includes('POST /v1/sign/translations'), again.join(','));
    assert.equal(fake.jobs.size, 1);
  } finally { await fake.close(); }
});

test('B4 polling errors leave the job to be resumed, not created again', async () => {
  const stateFile = tmpState();
  const script = { 'GET /v1/sign/translations/:id': () => err(503, 'unavailable') };
  const fake = await Fake.start({ key: KEY, script });
  try {
    await assert.rejects(P.translate({ base: fake.base, key: KEY, bytes: VIDEO, lessonId: LESSON, stateFile, ...fast }));
    delete script['GET /v1/sign/translations/:id'];
    await P.translate({ base: fake.base, key: KEY, bytes: VIDEO, lessonId: LESSON, stateFile, ...fast });
    assert.equal(fake.jobs.size, 1);
    assert.equal(fake.calls.filter((c) => c.path === '/v1/files' && c.method === 'POST').length, 1);
  } finally { await fake.close(); }
});

test('B4 asking again for a finished lesson costs nothing', async () => {
  const stateFile = tmpState();
  const fake = await Fake.start({ key: KEY });
  try {
    const a = await P.translate({ base: fake.base, key: KEY, bytes: VIDEO, lessonId: LESSON, stateFile, ...fast });
    const b = await P.translate({ base: fake.base, key: KEY, bytes: VIDEO, lessonId: LESSON, stateFile, ...fast });
    assert.equal(a.receipt.id, b.receipt.id);
    assert.equal(fake.calls.filter((c) => c.method === 'POST').length, 2);
    const other = await P.translate({ base: fake.base, key: KEY, bytes: VIDEO, lessonId: LESSON, model: 'iris.5.gaze', stateFile, ...fast });
    assert.notEqual(other.receipt.id, a.receipt.id);
  } finally { await fake.close(); }
});

test('B5 a request that never answers still ends by the deadline and the upload is written down', async () => {
  for (const stuck of ['GET /v1/sign/translations/:id', 'POST /v1/sign/translations']) {
    const stateFile = tmpState();
    const fake = await Fake.start({ key: KEY, script: { [stuck]: () => ({ hang: true }), 'DELETE /v1/files/:id': () => ({ hang: true }) } });
    try {
      const t0 = performance.now();
      await assert.rejects(P.translate({ base: fake.base, key: KEY, bytes: VIDEO, lessonId: LESSON, stateFile, ...fast, timeoutMs: 400, cleanupMs: 60 }));
      assert.ok(performance.now() - t0 < 2000, `${stuck} took ${Math.round(performance.now() - t0)} ms`);
      assert.equal(state(stateFile).pending.length, 1, stuck);
    } finally { await fake.close(); }
  }
});

test('B5 the page gives up on a helper that never answers', async () => {
  const never = (u, o) => new Promise((_, reject) => o.signal.addEventListener('abort', () => reject(o.signal.reason)));
  // AbortSignal.timeout does not hold Node's event loop open, so without this the run can end before the deadline fires.
  const hold = setTimeout(() => {}, 5000);
  try {
    await assert.rejects(C.requestIndex({ file: new Blob([VIDEO]), lessonId: LESSON, base: 'http://x', fetch: never, timeoutMs: 50 }), /took too long/);
  } finally { clearTimeout(hold); }
});

test('B7 a finished job that does not carry this lesson id is refused', async () => {
  const fake = await Fake.start({
    key: KEY,
    script: { jobDoneAfter: 1, 'GET /v1/sign/translations/:id': (call, { jobs }) => { const j = jobs.get(call.path.split('/').pop()); j.metadata = null; return null; } },
  });
  try {
    await assert.rejects(P.translate({ base: fake.base, key: KEY, bytes: VIDEO, lessonId: LESSON, ...fast }), (e) => e.code === 'wrong_lesson');
    assert.equal(fake.files.size, 0);
  } finally { await fake.close(); }
});
