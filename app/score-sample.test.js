const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const root = path.join(__dirname, '..');
const run = (...args) => JSON.parse(execFileSync(process.execPath, [path.join('scripts', 'score-sample.cjs'), ...args], { cwd: root, encoding: 'utf8' }));

test('scores the bundled receipt against the bundled script with no arguments', () => {
  const s = run();
  assert.equal(s.script_words, 128);
  assert.equal(s.caption_words, 133);
  assert.equal(s.wer, 0.336);
  assert.deepEqual(s.lines_without_caption, ['15.5-19 High in the sky, the air is cold.', '61.5-66 Plants help too. Their leaves give water back to the air.']);
});

test('takes the browser receipt file by path', () => {
  const s = run(path.join('sample', 'water-cycle.json'), path.join('app', 'demo', 'water-cycle-receipt.js'));
  assert.equal(s.wer, 0.336);
  assert.equal(s.script_lines, 11);
});

test('a plain JSON translation still works', () => {
  global.self = global.self || {};
  require('./demo/water-cycle-receipt.js');
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'score-')), 'translation.json');
  fs.writeFileSync(file, JSON.stringify(self.DEMO_RECEIPTS.water));
  assert.equal(run(path.join('sample', 'water-cycle.json'), file).wer, 0.336);
});
