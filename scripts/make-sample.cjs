// Generates a demo clip with a Sign-Speak avatar (slg.3.md), downloads it, and saves the generation record.
// A fixed Idempotency-Key means running this again returns the same job instead of paying twice.
//   node make-sample.cjs <script.json> <video-out> <record-out>
const fs = require('node:fs');
const P = require('../app/proxy.js');

const [scriptFile, videoOut, recordOut] = process.argv.slice(2);
const cfg = P.configFromEnv(process.env);
const lesson = JSON.parse(fs.readFileSync(scriptFile, 'utf8'));
const headers = { authorization: `Bearer ${cfg.key}`, 'content-type': 'application/json' };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(method, p, body, extra = {}) {
  const res = await fetch(`${cfg.base}${p}`, { method, headers: { ...headers, ...extra }, body: body && JSON.stringify(body), signal: AbortSignal.timeout(60000) });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(`${method} ${p} ${res.status} ${data?.error?.code || ''}`);
  return data;
}

(async () => {
  const t0 = Date.now();
  const body = {
    model: 'slg.3.md',
    input: { segments: lesson.segments.map(({ start, end, text }) => ({ start, end, text })) },
    avatar: lesson.avatar || 'default-female',
    metadata: { sample: lesson.sample || 'water-cycle-v1' },
  };
  let job = await api('POST', '/sign/generations', body, { 'idempotency-key': `iris5-sample-${lesson.sample || 'water-cycle-v1'}` });
  console.log('created', job.id, job.status);
  while (!['completed', 'failed', 'canceled'].includes(job.status)) {
    if (Date.now() - t0 > 20 * 60 * 1000) throw new Error('generation still running after 20 minutes');
    await sleep(5000);
    job = await api('GET', `/sign/generations/${job.id}`);
  }
  if (job.status !== 'completed') throw new Error(`generation ${job.status}: ${job.error?.code || ''}`);
  const video = await fetch(job.output.url, { signal: AbortSignal.timeout(120000) });
  if (!video.ok) throw new Error(`download ${video.status}`);
  fs.writeFileSync(videoOut, Buffer.from(await video.arrayBuffer()));
  // The download link is short-lived and must not be kept.
  const record = { ...job, output: { ...job.output, url: '(short-lived link removed)' }, wall_seconds: (Date.now() - t0) / 1000 };
  const text = JSON.stringify(record, null, 1);
  if (text.includes(cfg.key)) throw new Error('key in record');
  fs.writeFileSync(recordOut, text);
  console.log(JSON.stringify({ id: job.id, status: job.status, usage: job.usage, duration: job.output.duration_sec, segments: job.segments?.length, bytes: fs.statSync(videoOut).size, wall_seconds: record.wall_seconds }));
})().catch((e) => { console.error(e.message); process.exit(1); });
