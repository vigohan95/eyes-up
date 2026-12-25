const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Fake = require('./fake-signspeak.js');
const P = require('./proxy.js');
const C = require('./translate.js');
const L = require('./lessons.js');

const KEY = 's8k_sk_test_only_not_a_real_key_0123456789';
const VIDEO = Buffer.from('not really a video, just bytes for the stand-in');
const LESSON = Fake.keyOf(VIDEO);
const fast = { pollMs: 2, timeoutMs: 2000, deleteTries: 3, deleteWaitMs: 1 };

function tmpState() {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'iris5-proxy-')), 'pending.json');
}
function paths(fake) {
  return fake.calls.map((c) => `${c.method} ${c.path.replace(/(file|slrtx)_fake\d+/, ':id')}`);
}

test('upload, translate with lesson_id, poll, then delete the upload', async () => {
  const fake = await Fake.start({ key: KEY });
  try {
    const out = await P.translate({ base: fake.base, key: KEY, bytes: VIDEO, lessonId: LESSON, model: 'iris.5.glance', ...fast });
    assert.equal(out.receipt.status, 'completed');
    assert.equal(out.receipt.metadata.lesson_id, LESSON);
    assert.equal(out.fileDeleted, true);
    assert.equal(fake.files.size, 0);
    const seq = paths(fake);
    assert.equal(seq.find((p) => p.startsWith('POST')), 'POST /v1/files');
    assert.equal(seq.at(-1), 'DELETE /v1/files/:id');
    assert.ok(seq.indexOf('POST /v1/sign/translations') > seq.lastIndexOf('GET /v1/files/:id'));
    assert.equal(fake.calls.find((c) => c.method === 'POST' && c.path === '/v1/files').bytes, VIDEO.length);
    const create = fake.calls.find((c) => c.method === 'POST' && c.path === '/v1/sign/translations');
    assert.deepEqual(create.json.input, { file_id: create.json.input.file_id });
    assert.match(create.json.input.file_id, /^file_fake/);
    assert.equal(create.json.model, 'iris.5.glance');
    assert.ok(create.idem && create.idem.length <= 255);
  } finally { await fake.close(); }
});

test('the wall clock jumping ahead mid-run does not end the run early', async () => {
  const realNow = Date.now;
  let skew = 0;
  const fake = await Fake.start({ key: KEY, script: { 'POST /v1/sign/translations': () => { skew = 3600 * 1000; return null; } } });
  Date.now = () => realNow() + skew;
  try {
    const out = await P.translate({ base: fake.base, key: KEY, bytes: VIDEO, lessonId: LESSON, ...fast });
    assert.equal(skew, 3600 * 1000);
    assert.equal(out.receipt.status, 'completed');
    assert.equal(out.fileDeleted, true);
  } finally { Date.now = realNow; await fake.close(); }
});

test('a failed translation still deletes the upload and reports the API code', async () => {
  const fake = await Fake.start({ key: KEY, script: { failJob: true } });
  try {
    await assert.rejects(P.translate({ base: fake.base, key: KEY, bytes: VIDEO, lessonId: LESSON, ...fast }), (e) => e.code === 'inference_failed');
    assert.equal(fake.files.size, 0);
  } finally { await fake.close(); }
});

test('a translation that never finishes times out at the deadline, is left running, and the upload is deleted', async () => {
  const fake = await Fake.start({ key: KEY, script: { jobDoneAfter: Infinity } });
  try {
    const t0 = performance.now();
    await assert.rejects(P.translate({ base: fake.base, key: KEY, bytes: VIDEO, lessonId: LESSON, ...fast, timeoutMs: 400 }), (e) => e.code === 'timeout' && e.status === 504);
    assert.ok(performance.now() - t0 < 1500);
    // Canceling a running job still bills it, so it is kept for the next ask.
    assert.ok(!paths(fake).includes('POST /v1/sign/translations/:id/cancel'));
    assert.equal([...fake.jobs.values()][0].status, 'in_progress');
    assert.equal(fake.files.size, 0);
  } finally { await fake.close(); }
});

test('a file that stays processing times out before any translation is created', async () => {
  const fake = await Fake.start({ key: KEY, script: { fileReadyAfter: Infinity } });
  try {
    await assert.rejects(P.translate({ base: fake.base, key: KEY, bytes: VIDEO, lessonId: LESSON, ...fast, timeoutMs: 400 }), (e) => e.code === 'timeout');
    assert.ok(!paths(fake).includes('POST /v1/sign/translations'));
    assert.equal(fake.files.size, 0);
  } finally { await fake.close(); }
});

test('a rejected file stops before translation; its 404 on delete counts as gone', async () => {
  const fake = await Fake.start({
    key: KEY,
    script: { rejectFile: true, 'DELETE /v1/files/:id': () => ({ status: 404, body: { error: { type: 'not_found_error', code: 'not_found', message: 'No such file.' }, request_id: 'r' } }) },
  });
  const stateFile = tmpState();
  try {
    await assert.rejects(P.translate({ base: fake.base, key: KEY, bytes: VIDEO, lessonId: LESSON, stateFile, ...fast }), (e) => e.code === 'unsupported_media');
    assert.ok(!paths(fake).includes('POST /v1/sign/translations'));
    assert.equal(paths(fake).filter((p) => p.startsWith('DELETE')).length, 1);
    assert.deepEqual(JSON.parse(fs.readFileSync(stateFile, 'utf8')).pending, []);
  } finally { await fake.close(); }
});

test('delete is retried after server errors', async () => {
  let left = 2;
  const fake = await Fake.start({ key: KEY, script: { 'DELETE /v1/files/:id': () => (left-- > 0 ? { status: 500, body: { error: { type: 'api_error', code: 'internal', message: 'x' }, request_id: 'r' } } : null) } });
  try {
    const out = await P.translate({ base: fake.base, key: KEY, bytes: VIDEO, lessonId: LESSON, ...fast });
    assert.equal(out.fileDeleted, true);
    assert.equal(paths(fake).filter((p) => p.startsWith('DELETE')).length, 3);
    assert.equal(fake.files.size, 0);
  } finally { await fake.close(); }
});

test('a delete that keeps failing is written down and cleared on the next start', async () => {
  const stateFile = tmpState();
  const broken = await Fake.start({ key: KEY, script: { 'DELETE /v1/files/:id': () => ({ status: 503, body: { error: { type: 'api_error', code: 'unavailable', message: 'x' }, request_id: 'r' } }) } });
  let fileId;
  const port = Number(new URL(broken.base).port);
  try {
    const out = await P.translate({ base: broken.base, key: KEY, bytes: VIDEO, lessonId: LESSON, stateFile, ...fast });
    assert.equal(out.fileDeleted, false);
    assert.equal(out.receipt.status, 'completed');
    fileId = [...broken.files.keys()][0];
    assert.deepEqual(JSON.parse(fs.readFileSync(stateFile, 'utf8')).pending.map((p) => [p.base, p.id]), [[broken.base, fileId]]);
    assert.ok(!fs.readFileSync(stateFile, 'utf8').includes(KEY));
  } finally { await broken.close(); }

  const fixed = await Fake.start({ key: KEY, port, script: { 'DELETE /v1/files/:id': (call) => (call.path.endsWith(fileId) ? { status: 200, body: { id: fileId, object: 'file', deleted: true } } : null) } });
  try {
    const left = await P.retryPending({ base: fixed.base, key: KEY, stateFile, ...fast });
    assert.deepEqual(left, []);
    assert.deepEqual(JSON.parse(fs.readFileSync(stateFile, 'utf8')).pending, []);
    assert.ok(paths(fixed).includes('DELETE /v1/files/:id'));
  } finally { await fixed.close(); }
});

test('create is retried with the same Idempotency-Key so only one job is billed', async () => {
  let first = true;
  const fake = await Fake.start({ key: KEY, script: { 'POST /v1/sign/translations': () => (first ? ((first = false), { status: 502, body: { error: { type: 'api_error', code: 'bad_gateway', message: 'x' }, request_id: 'r' } }) : null) } });
  try {
    const out = await P.translate({ base: fake.base, key: KEY, bytes: VIDEO, lessonId: LESSON, ...fast });
    assert.equal(out.receipt.status, 'completed');
    const creates = fake.calls.filter((c) => c.method === 'POST' && c.path === '/v1/sign/translations');
    assert.equal(creates.length, 2);
    assert.equal(creates[0].idem, creates[1].idem);
    assert.equal(fake.jobs.size, 1);
  } finally { await fake.close(); }
});

test('the key only ever comes from SIGNSPEAK_API_KEY', () => {
  assert.throws(() => P.configFromEnv({}), (e) => /SIGNSPEAK_API_KEY/.test(e.message));
  assert.throws(() => P.configFromEnv({ SIGN_SPEAK_API_KEY: KEY }), /SIGNSPEAK_API_KEY/);
  const cfg = P.configFromEnv({ SIGNSPEAK_API_KEY: KEY });
  assert.equal(cfg.key, KEY);
  assert.equal(cfg.base, 'https://api.sign-speak.com/v1');
  assert.ok(!P.banner(cfg, 8787).includes(KEY));
  assert.ok(!JSON.stringify(cfg.toJSON ? cfg.toJSON() : {}).includes(KEY));
  assert.ok(!require('node:util').inspect(cfg).includes(KEY));
});

async function withServer(fakeOpts, fn) {
  const fake = await Fake.start({ key: KEY, ...fakeOpts });
  const server = P.createServer({ base: fake.base, key: fakeOpts.serverKey ?? KEY, root: __dirname, stateFile: tmpState(), ...fast });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const origin = `http://127.0.0.1:${server.address().port}`;
  try { await fn({ fake, origin }); } finally {
    await new Promise((r) => server.close(r));
    await fake.close();
  }
}
test('the page can ask whether the helper has a key, and learns nothing else', async () => {
  await withServer({}, async ({ origin }) => {
    assert.deepEqual(await (await fetch(`${origin}/api/status`)).json(), { has_key: true });
  });
  const bare = P.createServer({ pageOnly: true, root: __dirname });
  await new Promise((r) => bare.listen(0, '127.0.0.1', r));
  try {
    const res = await fetch(`http://127.0.0.1:${bare.address().port}/api/status`);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { has_key: false });
  } finally { await new Promise((r) => bare.close(r)); }
});

async function raw(res) {
  return { status: res.status, text: await res.text(), headers: JSON.stringify([...res.headers]) };
}

test('the server refuses other sites and requests without the app header, before calling the API', async () => {
  await withServer({}, async ({ fake, origin }) => {
    const url = `${origin}/api/translate?lesson_id=${encodeURIComponent(LESSON)}`;
    const evil = await fetch(url, { method: 'POST', body: VIDEO, headers: { 'x-iris5': '1', origin: 'https://evil.example' } });
    assert.equal(evil.status, 403);
    const bare = await fetch(url, { method: 'POST', body: VIDEO, headers: { origin } });
    assert.equal(bare.status, 403);
    const pre = await fetch(url, { method: 'OPTIONS', headers: { origin: 'https://evil.example', 'access-control-request-method': 'POST', 'access-control-request-headers': 'x-iris5' } });
    assert.equal(pre.headers.get('access-control-allow-origin'), null);
    assert.equal(fake.calls.length, 0);
  });
});

test('the server checks lesson_id and model before uploading', async () => {
  await withServer({}, async ({ fake, origin }) => {
    const h = { 'x-iris5': '1', origin };
    assert.equal((await fetch(`${origin}/api/translate?lesson_id=../../x`, { method: 'POST', body: VIDEO, headers: h })).status, 400);
    assert.equal((await fetch(`${origin}/api/translate?lesson_id=${encodeURIComponent(LESSON)}&model=slr.4.md`, { method: 'POST', body: VIDEO, headers: h })).status, 400);
    assert.equal((await fetch(`${origin}/api/translate?lesson_id=${encodeURIComponent(LESSON)}`, { method: 'POST', headers: h })).status, 400);
    assert.equal(fake.calls.length, 0);
  });
});

test('no response from the server carries the key, on success or on an upstream auth error', async () => {
  await withServer({}, async ({ origin }) => {
    const ok = await raw(await fetch(`${origin}/api/translate?lesson_id=${encodeURIComponent(LESSON)}`, { method: 'POST', body: VIDEO, headers: { 'x-iris5': '1', origin } }));
    assert.equal(ok.status, 200);
    assert.ok(!ok.text.includes(KEY) && !ok.headers.includes(KEY));
    assert.equal(JSON.parse(ok.text).receipt.metadata.lesson_id, LESSON);
  });
  await withServer({ serverKey: `${KEY}_wrong` }, async ({ origin }) => {
    const bad = await raw(await fetch(`${origin}/api/translate?lesson_id=${encodeURIComponent(LESSON)}`, { method: 'POST', body: VIDEO, headers: { 'x-iris5': '1', origin } }));
    assert.equal(bad.status, 502);
    assert.equal(JSON.parse(bad.text).error.code, 'invalid_api_key');
    assert.ok(!bad.text.includes(KEY) && !bad.headers.includes(KEY));
  });
});

test('the server hands out app files only, never dotfiles or paths outside the app', async () => {
  await withServer({}, async ({ origin }) => {
    const page = await fetch(`${origin}/`);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /<html/i);
    for (const p of ['/%2e%2e/README.md', '/..%5cREADME.md', '/.pending.json', '/fixtures/../../sample/plants.json']) {
      assert.equal((await fetch(`${origin}${p}`)).status, 404, p);
    }
  });
});

test('the page client gets a receipt the lesson library attaches without a length-only warning', async () => {
  await withServer({ script: { duration: 12 } }, async ({ fake, origin }) => {
    const file = new Blob([VIDEO]);
    const receipt = await C.requestIndex({ file, lessonId: LESSON, base: origin, fetch: (u, o) => fetch(u, { ...o, headers: { ...o.headers, origin } }) });
    const lib = L.create();
    lib.add({ id: LESSON, title: 'mine' });
    lib.setDuration(LESSON, 12.1);
    assert.deepEqual(lib.attachReceipt(LESSON, receipt), { ok: true });
    assert.equal(lib.get(LESSON).status, 'Index: iris.5.glance.');
    assert.equal(lib.get(LESSON).timeline.length > 0, true);
    assert.equal(fake.files.size, 0);
  });
});

test('the page client turns a proxy error into a plain message', async () => {
  const fakeFetch = async () => new Response(JSON.stringify({ error: { code: 'timeout', message: 'Sign-Speak did not finish in time.' } }), { status: 504 });
  await assert.rejects(C.requestIndex({ file: new Blob([VIDEO]), lessonId: LESSON, base: 'http://x', fetch: fakeFetch }), /did not finish in time/);
  const down = async () => { throw new TypeError('fetch failed'); };
  await assert.rejects(C.requestIndex({ file: new Blob([VIDEO]), lessonId: LESSON, base: 'http://x', fetch: down }), /local helper/);
});

test('video files answer byte ranges, so the player can jump inside a long lesson', async () => {
  await withServer({}, async ({ origin }) => {
    const full = fs.readFileSync(path.join(__dirname, 'demo', 'water-cycle.mp4'));
    const r = await fetch(`${origin}/demo/water-cycle.mp4`, { headers: { range: 'bytes=1000-1999' } });
    assert.equal(r.status, 206);
    assert.equal(r.headers.get('content-range'), `bytes 1000-1999/${full.length}`);
    assert.deepEqual(Buffer.from(await r.arrayBuffer()), full.subarray(1000, 2000));
    const tail = await fetch(`${origin}/demo/water-cycle.mp4`, { headers: { range: `bytes=${full.length - 10}-` } });
    assert.equal(tail.status, 206);
    assert.equal((await tail.arrayBuffer()).byteLength, 10);
    const bad = await fetch(`${origin}/demo/water-cycle.mp4`, { headers: { range: `bytes=${full.length + 5}-` } });
    assert.equal(bad.status, 416);
    const whole = await fetch(`${origin}/demo/water-cycle.mp4`);
    assert.equal(whole.headers.get('accept-ranges'), 'bytes');
  });
});
