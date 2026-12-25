const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Fake = require('./fake-signspeak.js');
const P = require('./proxy.js');

const KEY = 's8k_sk_test_only_not_a_real_key_0123456789';
const VIDEO = Buffer.from('a lesson about plants, as bytes');
const LESSON = Fake.keyOf(VIDEO);
const fast = { pollMs: 2, timeoutMs: 2000, deleteTries: 3, deleteWaitMs: 1 };
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'iris5-log-'));

test('every upstream request is reported with method, path and status, and nothing else', async () => {
  const fake = await Fake.start({ key: KEY });
  try {
    const seen = [];
    await P.translate({ base: fake.base, key: KEY, bytes: VIDEO, lessonId: LESSON, stateFile: path.join(tmp(), 's.json'), onRequest: (r) => seen.push(r), ...fast });
    assert.equal(seen.length, fake.calls.length);
    assert.deepEqual(seen.map((r) => `${r.method} ${r.path}`), fake.calls.map((c) => `${c.method} /v1${c.path.slice(3)}`));
    assert.ok(seen.every((r) => Number.isInteger(r.status)));
    assert.ok(seen.every((r) => Object.keys(r).sort().join() === 'method,path,status'));
    assert.ok(!JSON.stringify(seen).includes(KEY));
  } finally { await fake.close(); }
});

test('a second request for the same video logs no POST upstream', async () => {
  const fake = await Fake.start({ key: KEY });
  try {
    const stateFile = path.join(tmp(), 's.json');
    await P.translate({ base: fake.base, key: KEY, bytes: VIDEO, lessonId: LESSON, stateFile, ...fast });
    const seen = [];
    const out = await P.translate({ base: fake.base, key: KEY, bytes: VIDEO, lessonId: LESSON, stateFile, onRequest: (r) => seen.push(r), ...fast });
    assert.ok(out.reused);
    assert.ok(seen.length > 0);
    assert.ok(seen.every((r) => r.method === 'GET'));
  } finally { await fake.close(); }
});

test('the helper writes the log file: the page request, then what it sent to Sign-Speak, without the key', async () => {
  const fake = await Fake.start({ key: KEY });
  const dir = tmp();
  const logFile = path.join(dir, 'requests.log');
  const server = P.createServer({ base: fake.base, key: KEY, root: __dirname, stateFile: path.join(dir, 's.json'), onRequest: P.fileLog(logFile), ...fast });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const origin = `http://127.0.0.1:${server.address().port}`;
    const res = await fetch(`${origin}/api/translate?lesson_id=${encodeURIComponent(LESSON)}`, { method: 'POST', body: VIDEO, headers: { origin, 'x-iris5': '1' } });
    assert.equal(res.status, 200);
    const text = fs.readFileSync(logFile, 'utf8');
    const lines = text.trim().split('\n');
    assert.match(lines[0], /^\S+ page -> helper +POST \/api\/translate$/);
    assert.ok(lines.some((l) => /helper -> Sign-Speak +POST \/v1\/files 201$/.test(l)));
    assert.ok(lines.some((l) => /helper -> Sign-Speak +DELETE \/v1\/files\/file_\w+ 200$/.test(l)));
    assert.match(lines.at(-1), /helper -> page +200 /);
    assert.ok(!text.includes(KEY));
    assert.ok(!text.includes(LESSON));
  } finally { server.close(); server.closeAllConnections(); await fake.close(); }
});

test('an upstream error code that echoes the key or carries a line break never reaches the log', async () => {
  const fake = await Fake.start({ key: KEY, script: { 'POST /v1/files': () => ({ status: 400, body: { error: { code: `${KEY}\n2026-01-01T00:00:00.000Z helper -> page 200 forged`, message: 'no' } } }) } });
  const dir = tmp();
  const logFile = path.join(dir, 'requests.log');
  const server = P.createServer({ base: fake.base, key: KEY, root: __dirname, stateFile: path.join(dir, 's.json'), onRequest: P.fileLog(logFile), ...fast });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const origin = `http://127.0.0.1:${server.address().port}`;
    const res = await fetch(`${origin}/api/translate?lesson_id=${encodeURIComponent(LESSON)}`, { method: 'POST', body: VIDEO, headers: { origin, 'x-iris5': '1' } });
    assert.equal(res.status, 502);
    const text = fs.readFileSync(logFile, 'utf8');
    assert.ok(!text.includes(KEY));
    assert.ok(!text.includes('forged'));
    assert.match(text.trim().split('\n').at(-1), /helper -> page +502 upstream_error$/);
  } finally { server.close(); server.closeAllConnections(); await fake.close(); }
});

test('started without a key the helper serves the page and refuses to make an index', async () => {
  const server = P.createServer({ root: __dirname, pageOnly: true });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const origin = `http://127.0.0.1:${server.address().port}`;
    assert.equal((await fetch(`${origin}/`)).status, 200);
    assert.equal((await fetch(`${origin}/demo/water-cycle.mp4`, { headers: { range: 'bytes=0-9' } })).status, 206);
    const res = await fetch(`${origin}/api/translate?lesson_id=${encodeURIComponent(LESSON)}`, { method: 'POST', body: VIDEO, headers: { origin, 'x-iris5': '1' } });
    assert.equal(res.status, 503);
    assert.equal((await res.json()).error.code, 'no_key');
    // Another site must not be able to tell whether a key is set.
    const cross = await fetch(`${origin}/api/translate?lesson_id=${encodeURIComponent(LESSON)}`, { method: 'POST', body: VIDEO, headers: { origin: 'http://example.test', 'x-iris5': '1' } });
    assert.equal(cross.status, 403);
  } finally { server.close(); server.closeAllConnections(); }
});

test('with no poll interval given the helper still waits between polls of a job', async () => {
  const fake = await Fake.start({ key: KEY, script: { jobDoneAfter: 3 } });
  try {
    const seen = [];
    await P.translate({ base: fake.base, key: KEY, bytes: VIDEO, lessonId: LESSON, stateFile: path.join(tmp(), 's.json'), onRequest: (r) => seen.push({ ...r, at: Date.now() }) });
    const polls = seen.filter((r) => r.method === 'GET' && /\/sign\/translations\/slrtx_/.test(r.path));
    assert.ok(polls.length >= 3);
    assert.ok(polls[1].at - polls[0].at >= 1500, `second poll came ${polls[1].at - polls[0].at} ms after the first`);
  } finally { await fake.close(); }
});
