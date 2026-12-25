// Compares the IRIS back-translation with the script the avatar signed: word error rate and script lines with no caption over them.
//   node scripts/score-sample.cjs [script.json] [translation.json | receipt.js]
// With no arguments it scores the bundled lesson: sample/water-cycle.json against app/demo/water-cycle-receipt.js.
const path = require('node:path');
const root = path.join(__dirname, '..');
const [genFile = path.join(root, 'sample', 'water-cycle.json'), trFile = path.join(root, 'app', 'demo', 'water-cycle-receipt.js')] = process.argv.slice(2);
// The bundled receipt is a browser script that hangs itself on self.DEMO_RECEIPTS.
function load(file) {
  if (!file.endsWith('.js')) return require(path.resolve(file));
  globalThis.self = globalThis.self || {};
  require(path.resolve(file));
  return Object.values(self.DEMO_RECEIPTS)[0];
}
const gen = load(genFile);
const tr = load(trFile);
const words = (s) => s.toLowerCase().replace(/[^a-z0-9' ]+/g, ' ').split(/\s+/).filter(Boolean);
function wer(ref, hyp) {
  const d = Array.from({ length: ref.length + 1 }, (_, i) => [i, ...Array(hyp.length).fill(0)]);
  for (let j = 1; j <= hyp.length; j++) d[0][j] = j;
  for (let i = 1; i <= ref.length; i++) for (let j = 1; j <= hyp.length; j++) {
    d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (ref[i - 1] === hyp[j - 1] ? 0 : 1));
  }
  return d[ref.length][hyp.length] / ref.length;
}
const ref = words(gen.segments.map((s) => s.text).join(' '));
const hyp = words(tr.segments.map((s) => s.text).join(' '));
const overlap = (a, b) => Math.max(0, Math.min(a.end, b.end) - Math.max(a.start, b.start));
const uncovered = gen.segments.filter((g) => tr.segments.reduce((t, s) => t + overlap(g, s), 0) / (g.end - g.start) < 0.3);
const keyTerms = ['evaporation', 'condensation', 'precipitation', 'collection'];
console.log(JSON.stringify({
  script_words: ref.length, caption_words: hyp.length, wer: Number(wer(ref, hyp).toFixed(3)),
  script_lines: gen.segments.length, lines_without_caption: uncovered.map((g) => `${g.start}-${g.end} ${g.text}`),
  key_terms_in_captions: keyTerms.map((k) => [k, hyp.filter((w) => w === k).length]),
}, null, 1));
