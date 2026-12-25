const test = require('node:test');
const assert = require('node:assert/strict');
const G = require('./gaps.js');
const { weather } = require('./demo-receipts.js');
const timeline = G.buildTimeline(weather);
const { restoreNote } = require('./notebook.js');

test('reloading the same lesson keeps the original gap and caption anchors', () => {
  for (const at of [19, 27]) {
    const [note] = G.markConfused([], timeline, at);
    assert.deepEqual(restoreNote(note, timeline), note);
  }
});

test('a saved caption cannot leak into notes or VTT with a missing or changed index', () => {
  const [note] = G.markConfused([], timeline, 12);
  assert.equal(note.label, 'First, rain.');
  assert.deepEqual(restoreNote(note, []), G.timeNote(12));
  const changed = timeline.map((r) => ({ ...r, text: 'A different lesson' }));
  assert.deepEqual(restoreNote(note, changed), G.timeNote(12));
});

test('a time-only mark stays a time mark even when a caption now covers it', () => {
  assert.deepEqual(restoreNote(G.timeNote(19), timeline), G.timeNote(19));
});

test('a mark just before a caption edge restores to the same row', () => {
  for (const at of [11.5999, 15.7999, 20.9997, 33.9997]) {
    const [note] = G.markConfused([], timeline, at);
    assert.deepEqual(restoreNote(note, timeline), note, String(at));
  }
});
