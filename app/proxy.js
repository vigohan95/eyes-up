// Local helper: serves the app and makes the Sign-Speak index for a lesson the student picked.
// The secret key stays in this process; the page never sees it.
//   SIGNSPEAK_API_KEY=... node proxy.js   then open http://127.0.0.1:8787/
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const crypto = require('node:crypto');
const Lessons = require('./lessons.js');

const API = 'https://api.sign-speak.com/v1';
const MODELS = new Set(['iris.5.glimpse', 'iris.5.glance', 'iris.5.view', 'iris.5.gaze']);
const LESSON_ID = /^file:[0-9a-f]{32}:\d{1,13}$/;
// Ids go into URLs and the state file, so anything else from upstream is refused.
const FILE_ID = /^file_[A-Za-z0-9]{1,64}$/;
const JOB_ID = /^slrtx_[A-Za-z0-9]{1,64}$/;
const MAX_UPLOAD = 1024 ** 3;
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css', '.json': 'application/json', '.webm': 'video/webm', '.mp4': 'video/mp4', '.png': 'image/png', '.svg': 'image/svg+xml' };

class ProxyError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

// Deadlines count on a clock that never steps; the wall clock can jump (NTP, sleep, a VM syncing) and would end a run early.
const tick = () => Math.floor(performance.now());
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const timeoutError = () => new ProxyError(504, 'timeout', 'Sign-Speak did not finish in time. Ask again later; a job already started is picked up, not started again.');

function client({ base, key, fetch = globalThis.fetch, requestMs = 60000, onRequest }) {
  const prefix = new URL(base).pathname.replace(/\/$/, '');
  // The query can carry lesson ids; the log gets the path only.
  const report = (method, p, status) => { try { onRequest?.({ method, path: prefix + p.split('?')[0], status }); } catch {} };
  return async function call(method, p, { json, form, idem, until } = {}) {
    const headers = { authorization: `Bearer ${key}` };
    let body;
    if (json) { headers['content-type'] = 'application/json'; body = JSON.stringify(json); }
    if (form) body = form;
    if (idem) headers['idempotency-key'] = idem;
    // One clock covers headers and body, so a stalled response can't hold the queue.
    const signal = AbortSignal.timeout(Math.max(1, Math.min(requestMs, (until ?? Infinity) - tick())));
    let res;
    let text;
    try {
      res = await fetch(`${base}${p}`, { method, headers, body, signal });
      text = await res.text();
    } catch {
      report(method, p, res?.status ?? 0);
      throw new ProxyError(502, 'network', 'Could not reach Sign-Speak.');
    }
    report(method, p, res.status);
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = null; }
    if (!res.ok) {
      const err = new ProxyError(502, data?.error?.code || `http_${res.status}`, data?.error?.message || `Sign-Speak answered ${res.status}.`);
      err.upstream = res.status;
      err.retryAfter = Number(res.headers.get('retry-after')) || 0;
      throw err;
    }
    return data;
  };
}

// Retry only what can't double-bill: network drops and server errors, plus 429 with its wait.
async function retrying(fn, { tries, waitMs, deadline }) {
  for (let i = 1; ; i++) {
    if (tick() >= deadline) throw timeoutError();
    try {
      return await fn();
    } catch (e) {
      const again = e.code === 'network' || e.upstream >= 500 || e.upstream === 429;
      if (tick() >= deadline && again) throw timeoutError();
      if (!again || i >= tries) throw e;
      const wait = e.upstream === 429 ? Math.min(e.retryAfter * 1000 || waitMs, 30000) : waitMs;
      if (tick() + wait >= deadline) throw timeoutError();
      await sleep(wait);
    }
  }
}

async function pollUntil(get, done, { pollMs = 2000, deadline }) {
  for (;;) {
    const r = await retrying(get, { tries: 3, waitMs: pollMs, deadline });
    if (done(r)) return r;
    if (tick() + pollMs >= deadline) return null;
    await sleep(pollMs);
  }
}

function validState(s) {
  return s && typeof s === 'object' && !Array.isArray(s)
    && Array.isArray(s.pending) && s.pending.every((p) => p && typeof p.base === 'string' && typeof p.owner === 'string' && FILE_ID.test(p.id))
    && s.jobs && typeof s.jobs === 'object' && !Array.isArray(s.jobs) && Object.values(s.jobs).every((j) => j && JOB_ID.test(j.id))
    && (s.creating === undefined || (s.creating && typeof s.creating === 'object' && Object.values(s.creating).every((c) => c && FILE_ID.test(c.file_id) && typeof c.idem === 'string' && (c.at === undefined || Number.isFinite(c.at)))));
}

// Uploads still to delete, jobs already paid for, and creates whose reply never came.
// startHelper makes this the only helper running, so plain synchronous read-modify-write is enough.
function store(stateFile) {
  const fresh = () => ({ pending: [], jobs: {}, creating: {} });
  const memory = fresh();
  function load() {
    let text;
    try { text = fs.readFileSync(stateFile, 'utf8'); } catch (e) {
      if (e.code === 'ENOENT') return fresh();
      throw new ProxyError(500, 'state', 'The helper could not read its state file.');
    }
    let s = null;
    try { s = JSON.parse(text); } catch {}
    if (validState(s)) return { creating: {}, ...s };
    // Keep what was there for a person to look at; never overwrite it.
    fs.renameSync(stateFile, `${stateFile}.damaged-${Date.now()}`);
    return fresh();
  }
  function save(s) {
    const tmp = `${stateFile}.${process.pid}.tmp`;
    try {
      fs.writeFileSync(tmp, JSON.stringify(s));
      fs.renameSync(tmp, stateFile);
    } catch {
      fs.rmSync(tmp, { force: true });
      throw new ProxyError(500, 'state', 'The helper could not write its state file.');
    }
  }
  function update(fn) {
    if (!stateFile) { fn(memory); return memory; }
    const s = load();
    fn(s);
    save(s);
    return s;
  }
  return {
    read: () => (stateFile ? load() : memory),
    addPending: (owner, base, id) => update((s) => { if (!s.pending.some((p) => p.owner === owner && p.base === base && p.id === id)) s.pending.push({ owner, base, id }); }),
    removePending: (owner, base, id) => update((s) => { s.pending = s.pending.filter((p) => !(p.owner === owner && p.base === base && p.id === id)); }),
    setJob: (k, job) => update((s) => { s.jobs[k] = job; delete s.creating[k]; }),
    forgetJob: (k) => update((s) => { delete s.jobs[k]; }),
    setCreating: (k, c) => update((s) => { s.creating[k] = c; }),
    clearCreating: (k) => update((s) => { delete s.creating[k]; }),
  };
}

// Entries are tied to the key that made them without storing the key itself.
const ownerOf = (key) => crypto.createHash('sha256').update(key).digest('hex').slice(0, 16);

async function deleteFile(call, id, { deleteTries = 3, deleteWaitMs = 1000, cleanupMs = 30000 }) {
  const end = tick() + cleanupMs;
  for (let i = 1; i <= deleteTries && tick() < end; i++) {
    try {
      const r = await call('DELETE', `/files/${id}`, { until: end });
      if (r?.deleted === true) return true;
    } catch (e) {
      if (e.upstream === 404) return true;
    }
    if (i < deleteTries) await sleep(Math.min(deleteWaitMs * i, Math.max(0, end - tick())));
  }
  return false;
}

const FINAL = ['completed', 'failed', 'canceled'];
// The hint changes the result, so it rides in metadata (the job itself doesn't echo it) and a job is only reused for the same one.
const sameHint = (job, hint) => (job.metadata?.hint ?? '') === (hint ?? '');
const sameModel = (job, model) => typeof job.model === 'string' && (job.model === model || job.model.startsWith(`${model}-`));
// Results expire after 30 days; the record stays without segments.
const reusable = (job, model, hint) => Boolean(job) && sameModel(job, model) && sameHint(job, hint) && !['failed', 'canceled'].includes(job.status) && !(job.status === 'completed' && !Array.isArray(job.segments));
const cannotCheck = () => new ProxyError(502, 'cannot_check', 'Could not read the list of earlier jobs, so no new paid job was started. Try again.');

function readList(list, idPattern) {
  const ok = list && typeof list === 'object' && Array.isArray(list.data) && typeof list.has_more === 'boolean'
    && list.data.every((x) => x && typeof x === 'object' && idPattern.test(x.id ?? ''))
    && (!list.has_more || idPattern.test(list.last_id ?? ''));
  if (!ok) throw cannotCheck();
  return list;
}

// Found, or the whole list was read and nothing matched. Anything less refuses to start a new paid job.
async function findJob(call, { lessonId, model, hint, deadline }) {
  let after = '';
  for (let page = 0; page < 100; page++) {
    let list;
    try {
      list = readList(await retrying(() => call('GET', `/sign/translations?limit=100${after}`, { until: deadline }), { tries: 2, waitMs: 500, deadline }), JOB_ID);
    } catch (e) {
      // A plain refusal (bad key, no access) is the real answer; only an unreadable list blocks as unknown.
      if (e.upstream >= 400 && e.upstream < 500 && e.upstream !== 429) throw e;
      throw cannotCheck();
    }
    // List entries may leave fields out, so a candidate is judged on its full record.
    for (const j of list.data.filter((x) => x.metadata?.lesson_id === lessonId && !['failed', 'canceled'].includes(x.status))) {
      const full = await retrying(() => call('GET', `/sign/translations/${j.id}`, { until: deadline }), { tries: 2, waitMs: 500, deadline }).catch(() => { throw cannotCheck(); });
      if (full?.id === j.id && full.metadata?.lesson_id === lessonId && reusable(full, model, hint)) return full;
    }
    if (!list.has_more) return null;
    after = `&after=${list.last_id}`;
  }
  throw cannotCheck();
}

async function finishJob(call, st, jobKey, job, { lessonId, model, hint, pollMs, deadline }) {
  let end = job;
  if (!FINAL.includes(job.status)) {
    try {
      end = await pollUntil(() => call('GET', `/sign/translations/${job.id}`, { until: deadline }), (j) => FINAL.includes(j.status), { pollMs, deadline });
    } catch (e) {
      // Other polling errors keep the job on record so the next ask resumes it.
      if (e.code !== 'timeout') throw e;
      end = null;
    }
  }
  if (!end) {
    // Never cancel: a running job is billed for what it did and its result thrown away. It stays on record and the next ask picks it up.
    throw timeoutError();
  }
  if (end.status !== 'completed') {
    st.forgetJob(jobKey);
    if (end.status === 'failed') throw new ProxyError(502, end.error?.code || 'failed', end.error?.message || 'Sign-Speak could not translate this video.');
    throw new ProxyError(502, 'canceled', 'The translation was canceled.');
  }
  if (end.metadata?.lesson_id !== lessonId || !sameModel(end, model) || !sameHint(end, hint)) {
    st.forgetJob(jobKey);
    throw new ProxyError(502, 'wrong_lesson', 'Sign-Speak returned an index for a different video.');
  }
  return end;
}

const retryable = (e) => e.code === 'network' || e.upstream >= 500 || e.upstream === 429;

async function translate(opts) {
  const { base, key, bytes, lessonId, model = 'iris.5.glance', pollMs = 2000, timeoutMs = 15 * 60 * 1000, stateFile } = opts;
  const hint = opts.hint?.trim() || undefined;
  const body = (fileId) => ({ model, input: { file_id: fileId }, metadata: { lesson_id: lessonId, ...(hint && { hint }) }, ...(hint && { hint }) });
  // The page names the lesson by a hash of its bytes; recompute it so one video can't take another's index.
  if (lessonId !== await Lessons.fileKey(new Blob([bytes]))) throw new ProxyError(400, 'wrong_file', 'The video sent does not match its lesson.');
  const call = client(opts);
  const st = store(stateFile);
  const owner = ownerOf(key);
  const deadline = tick() + timeoutMs;
  const jobKey = `${owner}|${base}|${lessonId}|${model}${hint ? `|${hint}` : ''}`;
  const ctx = { ...opts, lessonId, model, hint, pollMs, deadline };
  const reuse = async (job) => {
    st.setJob(jobKey, { id: job.id });
    const receipt = await finishJob(call, st, jobKey, job, ctx);
    const left = st.read().pending.filter((p) => p.owner === owner && p.base === base);
    return { receipt, fileDeleted: left.length === 0, reused: true };
  };

  // Already paid for: resume or reuse it instead of uploading again.
  const prior = st.read().jobs[jobKey];
  if (prior) {
    let job = null;
    try {
      job = await retrying(() => call('GET', `/sign/translations/${prior.id}`, { until: deadline }), { tries: 3, waitMs: pollMs, deadline });
    } catch (e) {
      if (e.upstream !== 404) throw e;
    }
    if (reusable(job, model, hint)) return reuse(job);
    st.forgetJob(jobKey);
  }
  // A create that may have gone through: the same request with the same key returns that job, never a second one.
  const maybe = st.read().creating[jobKey];
  if (maybe) {
    const job = await call('POST', '/sign/translations', { json: body(maybe.file_id), idem: maybe.idem, until: deadline }).catch(() => null);
    if (JOB_ID.test(job?.id ?? '') && reusable(job, model, hint)) return reuse(job);
  }
  const found = await findJob(call, { lessonId, model, hint, deadline });
  if (found) return reuse(found);
  // Whatever the replay said, that job may exist and be billed; only after half an hour without it showing up is a new one allowed.
  if (maybe && Date.now() - (maybe.at ?? 0) < 30 * 60 * 1000) {
    throw new ProxyError(502, 'cannot_confirm', 'An earlier request for this video may still be running. Try again in a few minutes.');
  }
  if (maybe) st.clearCreating(jobKey);

  const form = new FormData();
  form.append('purpose', 'input');
  form.append('file', new Blob([bytes]), 'lesson.webm');
  const file = await call('POST', '/files', { form, until: deadline });
  if (!FILE_ID.test(file?.id ?? '')) throw new ProxyError(502, 'bad_upstream', 'Sign-Speak sent back an upload id this helper does not accept.');
  let receipt;
  let failure;
  try {
    st.addPending(owner, base, file.id);
    const ready = await pollUntil(() => call('GET', `/files/${file.id}`, { until: deadline }), (f) => f.status !== 'processing', { pollMs, deadline });
    if (!ready) throw timeoutError();
    if (ready.status !== 'ready') throw new ProxyError(502, ready.error?.code || 'file_rejected', ready.error?.message || 'Sign-Speak could not use this video.');
    if (tick() >= deadline) throw timeoutError();

    const idem = `iris5-${file.id}`;
    st.setCreating(jobKey, { idem, file_id: file.id, at: Date.now() });
    let job;
    let attempts = 0;
    try {
      job = await retrying(
        () => { attempts++; return call('POST', '/sign/translations', { json: body(file.id), idem, until: deadline }); },
        { tries: 3, waitMs: pollMs, deadline },
      );
    } catch (e) {
      // Only a refusal of the very first try proves nothing was made; after a lost reply the record stays for a replay.
      if (attempts === 1 && !retryable(e) && e.code !== 'timeout') st.clearCreating(jobKey);
      throw e;
    }
    if (!JOB_ID.test(job?.id ?? '')) throw new ProxyError(502, 'bad_upstream', 'Sign-Speak sent back a job id this helper does not accept.');
    st.setJob(jobKey, { id: job.id });
    receipt = await finishJob(call, st, jobKey, job, ctx);
  } catch (e) {
    failure = e;
  }
  const fileDeleted = await deleteFile(call, file.id, opts);
  try {
    if (fileDeleted) st.removePending(owner, base, file.id);
    else st.addPending(owner, base, file.id);
  } catch {}
  if (failure) throw failure;
  return { receipt, fileDeleted };
}

// Deletes uploads written down earlier, then (sweep) every upload this key still holds, whoever made it.
// Each found upload is written down before its delete, so a failed delete is never forgotten.
async function cleanup(opts) {
  const { base, key, sweep = false } = opts;
  const st = store(opts.stateFile);
  const call = client(opts);
  const owner = ownerOf(key);
  const mineLeft = () => st.read().pending.filter((p) => p.owner === owner && p.base === base);
  for (const { id } of mineLeft()) {
    if (await deleteFile(call, id, opts)) st.removePending(owner, base, id);
  }
  let listed = !sweep;
  if (sweep) {
    const t0 = Date.now() / 1000;
    const tried = new Set();
    let after = '';
    for (let page = 0; page < 1000; page++) {
      const list = readList(await retrying(() => call('GET', `/files?limit=100${after}`), { tries: 3, waitMs: 500, deadline: tick() + 60000 }), FILE_ID);
      const stayed = [];
      for (const f of list.data) {
        const ours = f && FILE_ID.test(f.id) && f.purpose === 'input' && f.created_at <= t0 && !tried.has(f.id);
        if (!ours) { if (f && FILE_ID.test(f.id)) stayed.push(f.id); continue; }
        tried.add(f.id);
        st.addPending(owner, base, f.id);
        if (await deleteFile(call, f.id, opts)) st.removePending(owner, base, f.id);
        else stayed.push(f.id);
      }
      if (!list.has_more) { listed = true; break; }
      // Deleted files drop out of the list, so the cursor is the last one still there, or the top again.
      after = stayed.length ? `&after=${stayed.at(-1)}` : '';
    }
  }
  const left = mineLeft();
  return { complete: listed && left.length === 0, left };
}

async function retryPending(opts) {
  return (await cleanup(opts)).left;
}

function configFromEnv(env) {
  const key = (env.SIGNSPEAK_API_KEY || '').trim();
  if (!key) throw new Error('Set SIGNSPEAK_API_KEY to a Sign-Speak secret key, then start again.');
  const cfg = { base: API };
  Object.defineProperty(cfg, 'key', { value: key, enumerable: false });
  return cfg;
}

function banner(cfg, port) {
  return `Eyes Up: open http://127.0.0.1:${port}/ (index requests go to ${cfg.base}; key read from SIGNSPEAK_API_KEY)`;
}

function sendJson(res, status, body, scrub) {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
  res.end(scrub(JSON.stringify(body)));
}

function staticFile(root, req, res) {
  let p;
  try { p = decodeURIComponent(new URL(req.url, 'http://x').pathname); } catch { p = null; }
  if (p === '/') p = '/index.html';
  const parts = p ? p.split('/').filter(Boolean) : [];
  const bad = !p || /[\\\0:]/.test(p) || parts.some((s) => s.startsWith('.')) || !TYPES[path.extname(p)];
  const full = bad ? null : path.join(root, ...parts);
  const rel = full && path.relative(root, full);
  if (!full || rel.startsWith('..') || path.isAbsolute(rel) || !fs.existsSync(full) || !fs.statSync(full).isFile()) {
    res.writeHead(404, { 'content-type': 'text/plain' });
    return res.end('Not found');
  }
  const head = { 'content-type': TYPES[path.extname(full)], 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'accept-ranges': 'bytes' };
  const size = fs.statSync(full).size;
  // Without ranges Chrome can't seek inside an mp4, so jumping back to a gap would do nothing.
  const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
  if (m && (m[1] || m[2])) {
    const start = m[1] ? Number(m[1]) : Math.max(0, size - Number(m[2]));
    const end = m[1] && m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
    if (start >= size || start > end) {
      res.writeHead(416, { 'content-range': `bytes */${size}` });
      return res.end();
    }
    res.writeHead(206, { ...head, 'content-range': `bytes ${start}-${end}/${size}`, 'content-length': end - start + 1 });
    return fs.createReadStream(full, { start, end }).pipe(res);
  }
  res.writeHead(200, { ...head, 'content-length': size });
  fs.createReadStream(full).pipe(res);
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(new ProxyError(413, 'too_large', 'That video is over 1 GB.')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function createServer(opts) {
  // Without a key the helper still serves the page and its bundled lessons; only making a new index is off.
  if (!opts.key && !opts.pageOnly) throw new Error('No usable Sign-Speak key.');
  if (opts.key && /\s/.test(opts.key)) throw new Error('No usable Sign-Speak key.');
  const scrub = (text) => (opts.key ? text.split(opts.key).join('[key]') : text);
  let busy = false;
  return http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    // The page asks this before offering to send a video, so a helper with no key is never sent one.
    if (url.pathname === '/api/status' && req.method === 'GET') return sendJson(res, 200, { has_key: Boolean(opts.key) }, scrub);
    if (url.pathname !== '/api/translate') {
      if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); return res.end(); }
      return staticFile(opts.root, req, res);
    }
    if (req.method !== 'POST') { res.writeHead(405); return res.end(); }
    // Only this page may spend credits: same Host (this port) and Origin, plus a header other sites can't send without CORS.
    const host = req.headers.host || '';
    const local = /^(127\.0\.0\.1|localhost):\d+$/.test(host) && host.endsWith(`:${req.socket.localPort}`);
    if (!local || req.headers.origin !== `http://${host}` || req.headers['x-iris5'] !== '1') {
      return sendJson(res, 403, { error: { code: 'forbidden', message: 'Only the study notes page can ask for an index.' } }, scrub);
    }
    if (!opts.key) return sendJson(res, 503, { error: { code: 'no_key', message: 'The helper was started without a Sign-Speak key. Set SIGNSPEAK_API_KEY and start it again to make an index.' } }, scrub);
    const lessonId = url.searchParams.get('lesson_id') || '';
    const model = url.searchParams.get('model') || 'iris.5.glance';
    if (!LESSON_ID.test(lessonId)) return sendJson(res, 400, { error: { code: 'bad_lesson', message: 'Unknown lesson id.' } }, scrub);
    if (!MODELS.has(model)) return sendJson(res, 400, { error: { code: 'bad_model', message: 'Unknown model.' } }, scrub);
    const hint = url.searchParams.get('hint') || '';
    // Metadata is capped at 2 KB upstream; a topic needs far less.
    if (hint.length > 200 || /[\u0000-\u001f]/.test(hint)) return sendJson(res, 400, { error: { code: 'bad_hint', message: 'The lesson topic is too long.' } }, scrub);
    if (busy) return sendJson(res, 429, { error: { code: 'busy', message: 'Another index is still being made. Wait for it to finish.' } }, scrub);
    busy = true;
    const note = (r) => { try { opts.onRequest?.(r); } catch {} };
    note({ from: 'page', method: 'POST', path: url.pathname });
    try {
      const bytes = await readBody(req, MAX_UPLOAD);
      if (!bytes.length) throw new ProxyError(400, 'empty', 'No video was sent.');
      const out = await translate({ ...opts, bytes, lessonId, model, hint });
      note({ to: 'page', status: 200, note: out.reused ? 'index already made, fetched again' : 'new index' });
      sendJson(res, 200, { receipt: out.receipt, file_deleted: out.fileDeleted, reused: Boolean(out.reused) }, scrub);
    } catch (e) {
      const known = e instanceof ProxyError;
      // Upstream chooses its own error codes; only ours go into the log.
      note({ to: 'page', status: known ? e.status : 500, note: known && LOCAL_CODES.has(e.code) ? e.code : known ? 'upstream_error' : 'internal' });
      sendJson(res, known ? e.status : 500, { error: { code: known ? e.code : 'internal', message: known ? e.message : 'The local helper hit an error.' } }, scrub);
    } finally {
      busy = false;
    }
  });
}

// Codes this file makes up itself. Anything else came from upstream and is logged as one fixed word.
const LOCAL_CODES = new Set(['network', 'timeout', 'cannot_check', 'state', 'bad_upstream', 'wrong_file', 'empty', 'too_large', 'no_key']);

// One line per request: who asked whom, method, path, status. No headers, no bodies, so the key and the video can't end up in it.
function fileLog(file) {
  return (r) => {
    const who = r.from === 'page' ? 'page -> helper      ' : r.to === 'page' ? 'helper -> page      ' : 'helper -> Sign-Speak';
    const what = r.to === 'page' ? `${r.status} ${r.note}` : r.from === 'page' ? `${r.method} ${r.path}` : `${r.method} ${r.path} ${r.status}`;
    fs.appendFileSync(file, `${new Date().toISOString()} ${who} ${what.replace(/[\r\n]+/g, ' ')}\n`);
  };
}

// One helper per machine: the port is the lock, and the OS frees it when the process dies.
// Below 32768: Linux never gives this one to an outgoing connection, which would look like a second helper.
const LOCK_PORT = 27817;

function holdLock(lockPort) {
  return new Promise((resolve, reject) => {
    // Nothing is ever said on this port. A connection left open on it would keep close() waiting for good.
    const lock = net.createServer((socket) => socket.destroy());
    lock.once('error', (e) => reject(e.code === 'EADDRINUSE' ? new Error(`Port ${lockPort} is in use. Another IRIS 5 helper, or another program, may be using it.`) : e));
    lock.listen({ port: lockPort, host: '127.0.0.1', exclusive: true }, () => resolve(lock));
  });
}

// Our own codes only; anything upstream sent is reported as one fixed word.
const OWN_CODES = new Set(['network', 'timeout', 'cannot_check', 'state', 'bad_upstream']);
const safeCode = (e) => (e instanceof ProxyError && OWN_CODES.has(e.code) ? e.code : 'upstream_error');

async function startHelper({ base = API, key, root = __dirname, stateFile, port = 8787, lockPort = LOCK_PORT, log = console.error, sweep = false, ...rest }) {
  const lock = await holdLock(lockPort);
  const opts = { ...rest, base, key, root, stateFile };
  // Clean up before taking requests, so it can't delete an upload a new request is using.
  // The key may belong to other projects too: only uploads this helper wrote down go, unless the owner asked for a sweep.
  let result = { complete: false, left: [] };
  try {
    result = await cleanup({ ...opts, sweep });
    if (!result.complete) log(`Start-up cleanup incomplete: ${result.left.length} upload(s) not deleted yet; retrying next start.`);
  } catch (e) {
    // Only a checked code goes to the log; upstream text could carry anything.
    log(`Start-up cleanup incomplete (${safeCode(e)}); retrying next start.`);
  }
  // If the key is refused or the page port is taken the lock must go too, or the next try is told a helper is already running.
  let server;
  try {
    server = createServer(opts);
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolve); });
  } catch (e) { lock.close(); throw e; }
  return {
    server,
    port: server.address().port,
    cleanup: result,
    close: () => new Promise((r) => { server.close(() => lock.close(() => r())); server.closeAllConnections(); }),
  };
}

if (require.main === module) {
  const port = Number(process.env.IRIS5_PORT) || 8787;
  if (!(process.env.SIGNSPEAK_API_KEY || '').trim()) {
    createServer({ root: __dirname, pageOnly: true })
      .once('error', (e) => { console.error(e.message); process.exit(1); })
      .listen(port, '127.0.0.1', () => console.log(`Eyes Up: open http://127.0.0.1:${port}/ (no SIGNSPEAK_API_KEY set: the bundled lessons work, making a new index is off)`));
    return;
  }
  let cfg;
  try { cfg = configFromEnv(process.env); } catch (e) { console.error(e.message); process.exit(1); }
  const stateFile = process.env.IRIS5_STATE || path.join(os.tmpdir(), 'eyes-up-helper-state.json');
  startHelper({ key: cfg.key, port, stateFile, sweep: process.env.IRIS5_SWEEP === 'all', ...(process.env.IRIS5_LOG && { onRequest: fileLog(process.env.IRIS5_LOG) }) })
    .then((h) => console.log(banner(cfg, h.port)))
    // Upstream errors never reach here (start-up cleanup logs only codes); these are lock and listen errors.
    .catch((e) => { console.error(e.message || 'The helper could not start.'); process.exit(1); });
}

module.exports = { translate, retryPending, cleanup, startHelper, configFromEnv, banner, createServer, fileLog, ProxyError };
