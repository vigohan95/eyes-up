// Back-translates the avatar sample through the helper's own translate(), the same path the page uses.
//   node translate-sample.cjs <video> <receipt-out> <state-file> [hint]
const fs = require('node:fs');
const P = require('../app/proxy.js');
const L = require('../app/lessons.js');
const [videoFile, out, stateFile, hint] = process.argv.slice(2);
const cfg = P.configFromEnv(process.env);
(async () => {
  const bytes = fs.readFileSync(videoFile);
  const lessonId = await L.fileKey(new Blob([bytes]));
  const t0 = Date.now();
  const r = await P.translate({ base: cfg.base, key: cfg.key, bytes, lessonId, model: 'iris.5.glance', hint, pollMs: 2000, timeoutMs: 15 * 60 * 1000, stateFile });
  const text = JSON.stringify(r.receipt, null, 1);
  if (text.includes(cfg.key)) throw new Error('key in receipt');
  fs.writeFileSync(out, text);
  console.log(JSON.stringify({ lessonId, hint: r.receipt.metadata?.hint ?? null, wall_seconds: (Date.now() - t0) / 1000, fileDeleted: r.fileDeleted, reused: Boolean(r.reused), status: r.receipt.status, model: r.receipt.model, confidence: r.receipt.confidence, usage: r.receipt.usage, segments: r.receipt.segments.length }));
})().catch((e) => { console.error(e.code || '', e.message); process.exit(1); });
