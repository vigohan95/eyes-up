// Stand-in for api.sign-speak.com/v1 so the proxy can be tested without spending credits.
// Shapes follow docs.sign-speak.com (files, sign/translations, errors) as read on 2026-12-22.
const http = require('node:http');

function start({ key, script = {}, port = 0 } = {}) {
  const calls = [];
  const files = new Map();
  const jobs = new Map();
  const idem = new Map();
  let n = 0;

  function send(res, status, body, headers = {}) {
    res.writeHead(status, { 'content-type': 'application/json', ...headers });
    res.end(JSON.stringify(body));
  }
  function fail(res, status, type, code, message) {
    send(res, status, { error: { type, code, message }, request_id: `req_fake${++n}` });
  }

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      const url = new URL(req.url, 'http://fake');
      const call = { method: req.method, path: url.pathname, auth: req.headers.authorization, idem: req.headers['idempotency-key'] };
      calls.push(call);
      if (req.headers.authorization !== `Bearer ${key}`) return fail(res, 401, 'authentication_error', 'invalid_api_key', 'Invalid API key.');
      const hook = script[`${req.method} ${url.pathname.replace(/\/(file|slrtx)_\w+/, '/:id')}`];
      if (hook) {
        const out = hook(call, { files, jobs });
        // A request that never gets an answer, like a stalled connection.
        if (out?.hang) return;
        if (out) return send(res, out.status, out.body, out.headers);
      }

      if (req.method === 'POST' && url.pathname === '/v1/files') {
        const text = body.toString('latin1');
        const purposeAt = text.indexOf('name="purpose"');
        const fileAt = text.indexOf('name="file"');
        if (purposeAt < 0 || fileAt < 0) return fail(res, 400, 'invalid_request_error', 'missing_field', 'purpose and file are required.');
        if (fileAt < purposeAt) return fail(res, 400, 'invalid_request_error', 'purpose_after_file', 'Send purpose before file.');
        const start = text.indexOf('\r\n\r\n', fileAt) + 4;
        const end = text.lastIndexOf('\r\n--');
        const id = `file_fake${++n}`;
        const f = { id: script.fileId ?? id, object: 'file', bytes: end - start, status: 'processing', purpose: 'input', mime_type: null, duration_sec: null, error: null, created_at: 1, expires_at: null, polls: 0, content: body.subarray(start, end) };
        files.set(f.id, f);
        call.bytes = f.bytes;
        return send(res, 201, view(f));
      }
      if (req.method === 'GET' && url.pathname === '/v1/files') {
        const all = [...files.values()].reverse();
        const from = url.searchParams.get('after') ? all.findIndex((f) => f.id === url.searchParams.get('after')) + 1 : 0;
        const limit = Number(url.searchParams.get('limit')) || 20;
        const page = all.slice(from, from + limit);
        return send(res, 200, { object: 'list', data: page.map(view), first_id: page[0]?.id ?? null, last_id: page.at(-1)?.id ?? null, has_more: from + limit < all.length });
      }
      const fm = url.pathname.match(/^\/v1\/files\/(file_\w+)$/);
      if (fm) {
        const f = files.get(fm[1]);
        if (!f) return fail(res, 404, 'not_found_error', 'not_found', 'No such file.');
        if (req.method === 'GET') {
          f.polls++;
          if (f.status === 'processing' && f.polls >= (script.fileReadyAfter ?? 2)) {
            f.status = script.rejectFile ? 'rejected' : 'ready';
            if (f.status === 'ready') { f.mime_type = 'video/webm'; f.duration_sec = script.duration ?? 12; }
            else f.error = { type: 'invalid_request_error', code: 'unsupported_media', message: 'Not a video.' };
          }
          return send(res, 200, view(f));
        }
        if (req.method === 'DELETE') {
          files.delete(f.id);
          return send(res, 200, { id: f.id, object: 'file', deleted: true });
        }
      }
      if (req.method === 'POST' && url.pathname === '/v1/sign/translations') {
        let r;
        try { r = JSON.parse(body.toString('utf8')); } catch { return fail(res, 400, 'invalid_request_error', 'invalid_json', 'Body is not JSON.'); }
        call.json = r;
        const key = req.headers['idempotency-key'];
        if (key && idem.has(key)) {
          if (script.dropCreateReply > 0) { script.dropCreateReply--; return; }
          return send(res, 202, strip(jobs.get(idem.get(key))), { 'idempotent-replayed': 'true' });
        }
        const f = files.get(r.input?.file_id);
        if (!f) return fail(res, 404, 'not_found_error', 'not_found', 'No such file.');
        if (f.status !== 'ready') return fail(res, 409, 'invalid_request_error', 'file_not_ready', 'File is still processing.');
        const id = `slrtx_fake${++n}`;
        const job = { id, object: 'sign.translation', model: r.model, status: 'queued', created_at: 1, started_at: null, completed_at: null, error: null, text: null, segments: [], confidence: null, caption_file: null, language: 'en', sign_language: 'ase', metadata: r.metadata ?? null, usage: null, polls: 0 };
        jobs.set(id, job);
        if (key) idem.set(key, id);
        // Accepted upstream but the reply never arrives.
        if (script.dropCreateReply > 0) { script.dropCreateReply--; job.hidden = true; return; }
        return send(res, 202, strip(job));
      }
      if (req.method === 'GET' && url.pathname === '/v1/sign/translations') {
        if (script.listBody !== undefined) { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(script.listBody); }
        const all = [...jobs.values()].filter((j) => !j.hidden).reverse().map(strip).map((j) => { const c = { ...j }; for (const k of script.listDrop || []) delete c[k]; return c; });
        const from = url.searchParams.get('after') ? all.findIndex((j) => j.id === url.searchParams.get('after')) + 1 : 0;
        const limit = Number(url.searchParams.get('limit')) || 20;
        const page = all.slice(from, from + limit);
        return send(res, 200, { object: 'list', data: page, first_id: page[0]?.id ?? null, last_id: page.at(-1)?.id ?? null, has_more: from + limit < all.length });
      }
      const jm = url.pathname.match(/^\/v1\/sign\/translations\/(slrtx_\w+)(\/cancel)?$/);
      if (jm) {
        const job = jobs.get(jm[1]);
        if (!job) return fail(res, 404, 'not_found_error', 'not_found', 'No such translation.');
        if (jm[2] && req.method === 'POST') {
          if (job.status === 'completed' || job.status === 'failed') return fail(res, 409, 'invalid_request_error', 'not_cancelable', 'Already finished.');
          job.status = 'canceled';
          return send(res, 200, strip(job));
        }
        if (req.method === 'GET') {
          job.polls++;
          const doneAfter = script.jobDoneAfter ?? 2;
          if (job.status === 'queued') job.status = 'in_progress';
          if (job.status === 'in_progress' && job.polls >= doneAfter) {
            if (script.failJob) {
              job.status = 'failed';
              job.error = { type: 'api_error', code: 'inference_failed', message: 'Model could not read the video.' };
            } else {
              job.status = 'completed';
              job.completed_at = 2;
              job.text = 'First, rain. Then snow.';
              job.segments = [
                { id: 'seg_fake1', start: 0.5, end: 2.0, text: 'First, rain.' },
                { id: 'seg_fake2', start: 4.0, end: 6.5, text: 'Then snow.' },
              ];
              job.confidence = 0.9;
              job.usage = { input_seconds: script.duration ?? 12 };
            }
          }
          return send(res, 200, strip(job));
        }
      }
      fail(res, 404, 'not_found_error', 'not_found', 'No such route.');
    });
  });

  function view(f) {
    const { polls, content, ...rest } = f;
    return rest;
  }
  function strip(job) {
    const { polls, hidden, ...rest } = job;
    return rest;
  }

  return new Promise((resolve) => {
    server.listen(port, '127.0.0.1', () => {
      resolve({
        base: `http://127.0.0.1:${server.address().port}/v1`,
        calls, files, jobs,
        close: () => new Promise((r) => { server.close(r); server.closeAllConnections(); }),
      });
    });
  });
}

// Same lesson id the page computes (lessons.js fileKey), done synchronously for tests.
function keyOf(buf) {
  const crypto = require('node:crypto');
  const CHUNK = 8 * 1024 * 1024;
  const n = Math.max(1, Math.ceil(buf.length / CHUNK));
  const all = Buffer.alloc(8 + n * 32);
  all.writeDoubleBE(buf.length, 0);
  for (let i = 0; i < n; i++) crypto.createHash('sha256').update(buf.subarray(i * CHUNK, (i + 1) * CHUNK)).digest().copy(all, 8 + i * 32);
  return `file:${crypto.createHash('sha256').update(all).digest('hex').slice(0, 32)}:${buf.length}`;
}

module.exports = { start, keyOf };
