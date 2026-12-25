const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const L = require('./lessons.js');
const G = require('./gaps.js');
global.self = global.self || {};
require('./demo/water-cycle-receipt.js');
const water = self.DEMO_RECEIPTS.water;

test('the bundled real index belongs to the bundled avatar video', async () => {
  const bytes = fs.readFileSync(path.join(__dirname, 'demo', 'water-cycle.mp4'));
  assert.equal(water.metadata.lesson_id, await L.fileKey(new Blob([bytes])));
  assert.equal(water.status, 'completed');
  assert.equal(water.model, 'iris.5.glance');
});

test('the library attaches it with no length-only warning', () => {
  const lib = L.create();
  lib.add({ id: water.metadata.lesson_id, title: 'water', receipt: water });
  lib.setDuration(water.metadata.lesson_id, 73.475);
  assert.equal(lib.get(water.metadata.lesson_id).status, 'Index: iris.5.glance.');
});

test('the sentence IRIS missed shows up as the first no-caption row', () => {
  const [first] = G.findGaps(water);
  assert.deepEqual([first.start, first.end], [14.9, 20.5]);
});
