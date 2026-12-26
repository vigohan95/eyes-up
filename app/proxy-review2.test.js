// Second review of the helper, each fault reproduced against the stand-in.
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
const err = (status, code, message = code) => ({ status, body: { error: { type: 'api_error', code, message }, request_id: 'r' } });
const state = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
const posts = (fake, p) => fake.calls.filter((c) => c.method === 'POST' && c.path === p).length;
// The system picks: a fixed number can already belong to another program's connection. Linux hands out 32768-60999,
// and a taken port used to fail the test and leave the process running.
const freePort = () => new Promise((resolve) => {
  const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
});

function tmpState() {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'iris5-proxy-')), 'state.json');
}
function seedJob(fake, i, extra = {}) {
  const id = `slrtx_seed${i}`;
  fake.jobs.set(id, { id, object: 'sign.translation', model: 'iris.5.glance', status: 'completed', created_at: 1, metadata: { lesson_id: `file:${String(i).padStart(32, '0')}:1` }, segments: [], text: '', usage: { input_seconds: 1 }, polls: 0, ...extra });
}

test('R1 start-up never prints what the API sent back, even if it echoes the key', async () => {
  const fake = await Fake.start({ key: KEY, script: { 'GET /v1/files': () => err(500, 'boom', `bad key ${KEY}`) } });
  const lines = [];
  let h;
  try {
    h = await P.startHelper({ base: fake.base, key: KEY, root: __dirname, stateFile: tmpState(), port: 0, lockPort: await freePort(), log: (s) => lines.push(s), sweep: true, ...fast });
    assert.ok(lines.length > 0);
    assert.ok(lines.every((l) => !l.includes(KEY)), lines.join('\n'));
    assert.ok(lines.some((l) => /cleanup incomplete/i.test(l)));
  } finally { await h?.close(); await fake.close(); }
});

test('R2 a second helper with the same key cannot start while the first runs', async () => {
  const fake = await Fake.start({ key: KEY });
  const port = await freePort();
  let a;
  try {
    a = await P.startHelper({ base: fake.base, key: KEY, root: __dirname, stateFile: tmpState(), port: 0, lockPort: port, log() {}, ...fast });
    await assert.rejects(P.startHelper({ base: fake.base, key: KEY, root: __dirname, stateFile: tmpState(), port: 0, lockPort: port, log() {}, ...fast }), /is in use/);
    await a.close();
    a = await P.startHelper({ base: fake.base, key: KEY, root: __dirname, stateFile: tmpState(), port: 0, lockPort: port, log() {}, ...fast });
  } finally { await a?.close(); await fake.close(); }
});

test('R2 a key the helper refuses lets go of the lock too', async () => {
  const fake = await Fake.start({ key: KEY });
  const port = await freePort();
  let a;
  try {
    await assert.rejects(P.startHelper({ base: fake.base, key: 'two words', root: __dirname, stateFile: tmpState(), port: 0, lockPort: port, log() {}, ...fast }), /No usable/);
    a = await P.startHelper({ base: fake.base, key: KEY, root: __dirname, stateFile: tmpState(), port: 0, lockPort: port, log() {}, ...fast });
  } finally { await a?.close(); await fake.close(); }
});

test('R2 a connection left open on the lock port cannot keep the helper from closing', async () => {
  const fake = await Fake.start({ key: KEY });
  const port = await freePort();
  let h;
  let stray;
  const within = (p, ms) => Promise.race([p.then(() => true), new Promise((r) => setTimeout(() => r(false), ms))]);
  let closing;
  try {
    h = await P.startHelper({ base: fake.base, key: KEY, root: __dirname, stateFile: tmpState(), port: 0, lockPort: port, log() {}, ...fast });
    stray = net.connect(port, '127.0.0.1');
    stray.on('error', () => {});
    // Whoever it is (a port scan, a forwarder, a stale client), the lock hangs up on it.
    assert.equal(await within(new Promise((r) => stray.once('close', r)), 2000), true, 'the lock kept a stranger connected');
    closing = h.close();
    assert.equal(await within(closing, 2000), true, 'close() never finished');
  } finally { stray?.destroy(); await (closing ?? h?.close()); await fake.close(); }
});

test('R2 a start-up asked to sweep cleans up before it takes any request', async () => {
  const fake = await Fake.start({ key: KEY });
  fake.files.set('file_old1', { id: 'file_old1', object: 'file', bytes: 1, status: 'ready', purpose: 'input', created_at: 1 });
  let h;
  try {
    h = await P.startHelper({ base: fake.base, key: KEY, root: __dirname, stateFile: tmpState(), port: 0, lockPort: await freePort(), log() {}, sweep: true, ...fast });
    assert.equal(fake.files.size, 0);
    assert.equal(h.cleanup.complete, true);
  } finally { await h?.close(); await fake.close(); }
});

test('start-up leaves other uploads under the key alone and still retries its own', async () => {
  const stateFile = tmpState();
  const broken = await Fake.start({ key: KEY, script: { 'DELETE /v1/files/:id': () => err(503, 'unavailable') } });
  await P.translate({ base: broken.base, key: KEY, bytes: VIDEO, lessonId: LESSON, stateFile, ...fast });
  const mine = state(stateFile).pending.map((p) => p.id);
  const kept = [...broken.files.values()];
  await broken.close();
  assert.equal(mine.length, 1);
  // Same address, same key, deletes working again, plus a file some other project uploaded with this key.
  const fake = await Fake.start({ key: KEY, port: Number(new URL(broken.base).port) });
  for (const f of kept) fake.files.set(f.id, f);
  fake.files.set('file_theirs1', { id: 'file_theirs1', object: 'file', bytes: 1, status: 'ready', purpose: 'input', created_at: 1 });
  let h;
  try {
    h = await P.startHelper({ base: fake.base, key: KEY, root: __dirname, stateFile, port: 0, lockPort: await freePort(), log() {}, ...fast });
    assert.deepEqual([...fake.files.keys()], ['file_theirs1']);
    assert.ok(!fake.calls.some((c) => c.method === 'GET' && c.path === '/v1/files'));
    assert.deepEqual(state(stateFile).pending, []);
    assert.equal(h.cleanup.complete, true);
  } finally { await h?.close(); await fake.close(); }
});

test('R3 a job far down the list is still found and nothing is paid again', async () => {
  const fake = await Fake.start({ key: KEY });
  try {
    seedJob(fake, 0, { metadata: { lesson_id: LESSON }, segments: [{ id: 'seg_a', start: 0, end: 1, text: 'hi' }] });
    for (let i = 1; i <= 600; i++) seedJob(fake, i);
    const out = await P.translate({ base: fake.base, key: KEY, bytes: VIDEO, lessonId: LESSON, ...fast });
    assert.equal(out.receipt.id, 'slrtx_seed0');
    assert.equal(posts(fake, '/v1/files'), 0);
    assert.equal(posts(fake, '/v1/sign/translations'), 0);
  } finally { await fake.close(); }
});

test('R3 a list that cannot be read to the end blocks a new paid job', async () => {
  for (const listBody of ['', '{"object":"list","data":[],"has_more":true,"last_id":"../x"}', 'not json']) {
    const fake = await Fake.start({ key: KEY, script: { listBody } });
    try {
      await assert.rejects(P.translate({ base: fake.base, key: KEY, bytes: VIDEO, lessonId: LESSON, ...fast }), (e) => e.code === 'cannot_check', JSON.stringify(listBody));
      assert.equal(posts(fake, '/v1/files'), 0);
    } finally { await fake.close(); }
  }
});

test('R3 a remembered job that is gone is replaced by another usable one, not a new upload', async () => {
  const stateFile = tmpState();
  const fake = await Fake.start({ key: KEY });
  try {
    await P.translate({ base: fake.base, key: KEY, bytes: VIDEO, lessonId: LESSON, stateFile, ...fast });
    const first = [...fake.jobs.keys()][0];
    seedJob(fake, 9, { metadata: { lesson_id: LESSON }, segments: [{ id: 'seg_b', start: 0, end: 1, text: 'hi' }] });
    fake.jobs.delete(first);
    const out = await P.translate({ base: fake.base, key: KEY, bytes: VIDEO, lessonId: LESSON, stateFile, ...fast });
    assert.equal(out.receipt.id, 'slrtx_seed9');
    assert.equal(posts(fake, '/v1/files'), 1);
  } finally { await fake.close(); }
});

test('R3 a create whose reply was lost is replayed with the same key, not created again', async () => {
  const stateFile = tmpState();
  const script = { dropCreateReply: 3 };
  const fake = await Fake.start({ key: KEY, script });
  try {
    await assert.rejects(P.translate({ base: fake.base, key: KEY, bytes: VIDEO, lessonId: LESSON, stateFile, ...fast, timeoutMs: 2000, requestMs: 200 }));
    assert.equal(fake.jobs.size, 1);
    script.dropCreateReply = 0;
    const out = await P.translate({ base: fake.base, key: KEY, bytes: VIDEO, lessonId: LESSON, stateFile, ...fast });
    assert.equal(out.receipt.status, 'completed');
    assert.equal(fake.jobs.size, 1);
    assert.equal(posts(fake, '/v1/files'), 1);
  } finally { await fake.close(); }
});

test('R3 a remembered job for another model is not reused', async () => {
  const stateFile = tmpState();
  const fake = await Fake.start({ key: KEY });
  try {
    const a = await P.translate({ base: fake.base, key: KEY, bytes: VIDEO, lessonId: LESSON, stateFile, ...fast });
    fake.jobs.get(a.receipt.id).model = 'iris.5.gaze';
    const b = await P.translate({ base: fake.base, key: KEY, bytes: VIDEO, lessonId: LESSON, stateFile, ...fast });
    assert.notEqual(b.receipt.id, a.receipt.id);
  } finally { await fake.close(); }
});

test('R4 the sweep writes each upload down before deleting it, and reports what it could not finish', async () => {
  for (const del of [() => err(503, 'unavailable'), (call) => ({ status: 200, body: { id: call.path.split('/').pop(), object: 'file', deleted: false } })]) {
    const stateFile = tmpState();
    const fake = await Fake.start({ key: KEY, script: { 'DELETE /v1/files/:id': del } });
    try {
      fake.files.set('file_lost1', { id: 'file_lost1', object: 'file', bytes: 1, status: 'ready', purpose: 'input', created_at: 1 });
      const r = await P.cleanup({ base: fake.base, key: KEY, stateFile, sweep: true, ...fast });
      assert.equal(r.complete, false);
      assert.deepEqual(r.left.map((p) => p.id), ['file_lost1']);
      assert.deepEqual(state(stateFile).pending.map((p) => p.id), ['file_lost1']);
    } finally { await fake.close(); }
  }
});

test('R4 the sweep goes through every page', async () => {
  const stateFile = tmpState();
  const fake = await Fake.start({ key: KEY });
  try {
    for (let i = 0; i < 2101; i++) fake.files.set(`file_many${i}`, { id: `file_many${i}`, object: 'file', bytes: 1, status: 'ready', purpose: 'input', created_at: 1 });
    const r = await P.cleanup({ base: fake.base, key: KEY, stateFile, sweep: true, ...fast, deleteWaitMs: 0 });
    assert.equal(r.complete, true);
    assert.equal(fake.files.size, 0);
  } finally { await fake.close(); }
});

test('R4 reusing a job still reports an upload that could not be deleted', async () => {
  const stateFile = tmpState();
  const fake = await Fake.start({ key: KEY, script: { 'DELETE /v1/files/:id': () => err(503, 'unavailable') } });
  try {
    const a = await P.translate({ base: fake.base, key: KEY, bytes: VIDEO, lessonId: LESSON, stateFile, ...fast });
    assert.equal(a.fileDeleted, false);
    const b = await P.translate({ base: fake.base, key: KEY, bytes: VIDEO, lessonId: LESSON, stateFile, ...fast });
    assert.equal(b.receipt.id, a.receipt.id);
    assert.equal(b.fileDeleted, false);
  } finally { await fake.close(); }
});

test('R5 uploads written down under one key are left alone by another key', async () => {
  const stateFile = tmpState();
  const fake = await Fake.start({ key: KEY });
  try {
    const other = `${KEY}x`;
    const old = await Fake.start({ key: other, port: 0, script: { 'DELETE /v1/files/:id': () => err(503, 'unavailable') } });
    await P.translate({ base: old.base, key: other, bytes: VIDEO, lessonId: LESSON, stateFile, ...fast }).catch(() => {});
    await old.close();
    const before = state(stateFile).pending.length;
    assert.equal(before, 1);
    // Same address, new key: its 404s say nothing about the old key's uploads.
    const same = await Fake.start({ key: KEY, port: Number(new URL(old.base).port) });
    try {
      await P.cleanup({ base: same.base, key: KEY, stateFile, sweep: true, ...fast });
      assert.equal(state(stateFile).pending.length, 1);
    } finally { await same.close(); }
  } finally { await fake.close(); }
});

test('R6 the lesson id must be the hash of the bytes sent', async () => {
  const fake = await Fake.start({ key: KEY });
  try {
    const other = Fake.keyOf(Buffer.from('some other lesson'));
    await assert.rejects(P.translate({ base: fake.base, key: KEY, bytes: VIDEO, lessonId: other, ...fast }), (e) => e.code === 'wrong_file');
    assert.equal(fake.calls.length, 0);
  } finally { await fake.close(); }
});
