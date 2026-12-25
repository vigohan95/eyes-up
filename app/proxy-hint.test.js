const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Fake = require('./fake-signspeak.js');
const P = require('./proxy.js');
const C = require('./translate.js');

const KEY = 's8k_sk_test_only_not_a_real_key_0123456789';
const VIDEO = Buffer.from('a lesson about the water cycle, as bytes');
const LESSON = Fake.keyOf(VIDEO);
const fast = { pollMs: 2, timeoutMs: 2000, deleteTries: 3, deleteWaitMs: 1 };
const tmpState = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'iris5-hint-')), 'pending.json');
const creates = (fake) => fake.calls.filter((c) => c.method === 'POST' && c.path === '/v1/sign/translations');
const uploads = (fake) => fake.calls.filter((c) => c.method === 'POST' && c.path === '/v1/files').length;

test('a topic goes upstream as hint and is kept on the job', async () => {
  const fake = await Fake.start({ key: KEY });
  try {
    const out = await P.translate({ base: fake.base, key: KEY, bytes: VIDEO, lessonId: LESSON, hint: 'water cycle', stateFile: tmpState(), ...fast });
    const [create] = creates(fake);
    assert.equal(create.json.hint, 'water cycle');
    assert.equal(out.receipt.metadata.hint, 'water cycle');
    assert.equal(out.receipt.metadata.lesson_id, LESSON);
  } finally { await fake.close(); }
});

test('no topic sends no hint field, as before', async () => {
  const fake = await Fake.start({ key: KEY });
  try {
    await P.translate({ base: fake.base, key: KEY, bytes: VIDEO, lessonId: LESSON, hint: '  ', stateFile: tmpState(), ...fast });
    const [create] = creates(fake);
    assert.ok(!('hint' in create.json));
    assert.deepEqual(create.json.metadata, { lesson_id: LESSON });
  } finally { await fake.close(); }
});

test('an index made without a topic is not handed back for a request with one, and the other way round', async () => {
  const fake = await Fake.start({ key: KEY });
  try {
    const stateFile = tmpState();
    await P.translate({ base: fake.base, key: KEY, bytes: VIDEO, lessonId: LESSON, stateFile, ...fast });
    const withHint = await P.translate({ base: fake.base, key: KEY, bytes: VIDEO, lessonId: LESSON, hint: 'water cycle', stateFile, ...fast });
    assert.ok(!withHint.reused);
    assert.equal(uploads(fake), 2);
    // Fresh state file: only the upstream list is left to match on.
    const plain = await P.translate({ base: fake.base, key: KEY, bytes: VIDEO, lessonId: LESSON, stateFile: tmpState(), ...fast });
    assert.ok(plain.reused);
    assert.ok(!plain.receipt.metadata.hint);
    assert.equal(uploads(fake), 2);
  } finally { await fake.close(); }
});

test('the same lesson and topic again is reused, found through the list, with no new upload', async () => {
  const fake = await Fake.start({ key: KEY });
  try {
    await P.translate({ base: fake.base, key: KEY, bytes: VIDEO, lessonId: LESSON, hint: 'water cycle', stateFile: tmpState(), ...fast });
    const again = await P.translate({ base: fake.base, key: KEY, bytes: VIDEO, lessonId: LESSON, hint: 'water cycle', stateFile: tmpState(), ...fast });
    assert.ok(again.reused);
    assert.equal(uploads(fake), 1);
    assert.equal(creates(fake).length, 1);
  } finally { await fake.close(); }
});

test('the server passes the page topic through and refuses an overlong one before uploading', async () => {
  const fake = await Fake.start({ key: KEY });
  const server = P.createServer({ base: fake.base, key: KEY, root: __dirname, stateFile: tmpState(), ...fast });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const headers = { 'x-iris5': '1', origin: base, 'content-type': 'application/octet-stream' };
  try {
    const long = await fetch(`${base}/api/translate?lesson_id=${encodeURIComponent(LESSON)}&hint=${'x'.repeat(201)}`, { method: 'POST', headers, body: VIDEO });
    assert.equal(long.status, 400);
    assert.equal(uploads(fake), 0);
    const receipt = await C.requestIndex({ file: new Blob([VIDEO]), lessonId: LESSON, hint: 'water cycle', base, fetch: (u, o) => fetch(u, { ...o, headers: { ...o.headers, origin: base } }) });
    assert.equal(receipt.metadata.hint, 'water cycle');
    assert.equal(creates(fake)[0].json.hint, 'water cycle');
  } finally {
    server.close();
    server.closeAllConnections();
    await fake.close();
  }
});
