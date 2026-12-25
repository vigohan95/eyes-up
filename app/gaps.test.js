const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const G = require('./gaps.js');
const { weather, numbers } = require('./demo-receipts.js');

test('finds the three gaps in the simulated weather lesson', () => {
  const gaps = G.findGaps(weather);
  assert.deepEqual(gaps.map((g) => [g.start, g.end]), [
    [9.0, 11.6],
    [15.8, 21.0],
    [31.5, 34.0],
  ]);
  const big = gaps[1];
  assert.equal(big.length, 5.2);
  assert.equal(big.before, 'sim_w05');
  assert.equal(big.after, 'sim_w06');
  assert.equal(big.jumpTo, 14.8);
});

test('1.4s pause and the 1.2s tail stay below the threshold', () => {
  const starts = G.findGaps(weather).map((g) => g.start);
  assert.ok(!starts.includes(35.6));
  assert.ok(!starts.includes(38.8));
  assert.equal(G.findGaps(weather, { minGap: 1.2 }).length, 5);
});

test('a trailing gap counts when the clip runs on', () => {
  const gaps = G.findGaps(numbers);
  assert.deepEqual(gaps.map((g) => [g.start, g.end]), [[11.2, 14.6], [20.3, 24]]);
  assert.equal(gaps[1].after, null);
});

test('exactly two seconds counts as a gap despite float error', () => {
  assert.equal(4.1 - 2.1 < 2, true);
  const between = { segments: [{ id: 'a', start: 0, end: 2.1 }, { id: 'b', start: 4.1, end: 5 }] };
  assert.deepEqual(G.findGaps(between).map((g) => [g.start, g.end]), [[2.1, 4.1]]);
  const tail = { segments: [{ id: 'a', start: 0, end: 2.1 }], usage: { input_seconds: 4.1 } };
  assert.deepEqual(G.findGaps(tail).map((g) => [g.start, g.end]), [[2.1, 4.1]]);
  const short = { segments: [{ id: 'a', start: 0, end: 2.1 }, { id: 'b', start: 4.099, end: 5 }] };
  assert.equal(G.findGaps(short).length, 0);
});

test('leading and trailing gaps use the clip length', () => {
  const r = { segments: [{ id: 'a', start: 3, end: 4, text: 'x' }], usage: { input_seconds: 10 } };
  assert.deepEqual(G.findGaps(r).map((g) => [g.start, g.end]), [[0, 3], [4, 10]]);
});

test('empty receipt: whole clip is one gap, or nothing without a length', () => {
  assert.deepEqual(G.findGaps({ segments: [], usage: { input_seconds: 6 } }).map((g) => [g.start, g.end]), [[0, 6]]);
  assert.deepEqual(G.findGaps({}), []);
  assert.deepEqual(G.buildTimeline({}), []);
});

test('overlapping or unsorted segments do not invent gaps', () => {
  const r = { segments: [
    { id: 'b', start: 5, end: 6, text: '' },
    { id: 'a', start: 0, end: 8, text: '' },
    { id: 'c', start: 11, end: 12, text: '' },
  ] };
  assert.deepEqual(G.findGaps(r).map((g) => [g.start, g.end]), [[8, 11]]);
});

test('timeline interleaves gap rows in time order with plain wording', () => {
  const tl = G.buildTimeline(weather);
  assert.equal(tl.length, 11);
  const i = tl.findIndex((r) => r.kind === 'gap' && r.start === 15.8);
  assert.equal(tl[i - 1].id, 'sim_w05');
  assert.equal(tl[i + 1].id, 'sim_w06');
  assert.equal(tl[i].text, 'No captions for 5.2 seconds. Replay the original video.');
  assert.ok(tl.every((r) => !/missed/i.test(r.text)));
});

test('pressing "didn\'t get it" at 19s saves a note that jumps back into the gap', () => {
  const tl = G.buildTimeline(weather);
  const notes = G.markConfused([], tl, 19);
  assert.equal(notes.length, 1);
  assert.equal(notes[0].kind, 'gap');
  assert.equal(notes[0].jumpTo, 14.8);
  assert.equal(notes[0].label, 'No captions 0:15.8–0:21.0');
});

test('pressing inside a captioned segment jumps to its start', () => {
  const tl = G.buildTimeline(weather);
  const [n] = G.markConfused([], tl, 30);
  assert.equal(n.rowId, 'sim_w06');
  assert.equal(n.jumpTo, 21.0);
});

test('a short pause press falls back to the row that just ended', () => {
  const tl = G.buildTimeline(weather);
  assert.equal(G.rowAt(tl, 36).id, 'sim_w07');
});

test('fallback picks the segment that ended last, not the one that started last', () => {
  const tl = G.buildTimeline({ segments: [
    { id: 'A', start: 0, end: 8, text: 'a' },
    { id: 'B', start: 5, end: 6, text: 'b' },
    { id: 'C', start: 9.5, end: 11, text: 'c' },
  ] });
  assert.equal(G.rowAt(tl, 8.5).id, 'A');
  assert.equal(G.rowAt(tl, 5.5).id, 'B');
});

test('a press with no index row falls back to a time note', () => {
  const [n] = G.markConfused([], [], 120);
  assert.deepEqual(n, { at: 120, rowId: null, kind: 'time', jumpTo: 119, label: 'Marked at 2:00.0' });
  assert.equal(G.timeNote(0.4).jumpTo, 0);
});

test('a press before the first caption is kept by time, never jumps forward', () => {
  const tl = G.buildTimeline(weather);
  assert.equal(G.rowAt(tl, 0.1), null);
  const [n] = G.markConfused([], tl, 0.1);
  assert.equal(n.kind, 'time');
  assert.ok(n.jumpTo <= 0.1);
});

test('a press in the stretch before the first caption is kept by time', () => {
  const tl = G.buildTimeline({ segments: [{ id: 'a', start: 8, end: 9, text: 'a' }], usage: { input_seconds: 10 } });
  assert.equal(tl[0].kind, 'gap');
  const [n] = G.markConfused([], tl, 5);
  assert.deepEqual(n, G.timeNote(5));
  assert.equal(n.jumpTo, 4);
});

test('rewind is capped so a long gap or segment does not lose the student\'s place', () => {
  const tl = G.buildTimeline({ segments: [{ id: 'a', start: 0, end: 2, text: 'a' }, { id: 'b', start: 3, end: 40, text: 'b' }], usage: { input_seconds: 90 } });
  assert.equal(G.markConfused([], tl, 38)[0].jumpTo, 28);
  assert.equal(G.markConfused([], tl, 80)[0].kind, 'gap');
  assert.equal(G.markConfused([], tl, 80)[0].jumpTo, 70);
  assert.equal(G.markConfused([], tl, 41)[0].jumpTo, 39);
});

test('fmt rounds before splitting minutes', () => {
  assert.equal(G.fmt(59.99), '1:00.0');
  assert.equal(G.fmt(59.94), '0:59.9');
  assert.equal(G.fmt(0), '0:00.0');
  assert.equal(G.fmt(125.25), '2:05.3');
});

test('clicking a gap row seeks the player', () => {
  const player = { currentTime: 0, played: 0, play() { this.played++; return Promise.resolve(); } };
  let handler;
  const container = { addEventListener: (type, fn) => { handler = fn; } };
  const seen = [];
  G.bindJumps(container, player, (t) => seen.push(t));
  const gapRow = G.buildTimeline(weather).find((r) => r.kind === 'gap' && r.start === 15.8);
  const el = { dataset: { jump: String(gapRow.jumpTo) }, closest() { return this; } };
  handler({ target: el });
  assert.equal(player.currentTime, 14.8);
  assert.equal(player.played, 1);
  assert.deepEqual(seen, [14.8]);
  handler({ target: { dataset: {}, closest() { return null; } } });
  assert.equal(player.played, 1);
});

// The simulated receipts must look like a real one without borrowing from it: only a real receipt's keys and times are kept as a fixture.
test('simulated receipts keep the real receipt keys but none of its times', () => {
  const shape = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'real-receipt-shape.json'), 'utf8'));
  const realTimes = new Set(shape.segment_times.flat());
  assert.equal(realTimes.size > 0, true);
  for (const demo of [weather, numbers]) {
    assert.deepEqual(Object.keys(demo).sort(), shape.keys);
    assert.deepEqual(Object.keys(demo.usage).sort(), shape.usage_keys);
    assert.deepEqual(Object.keys(demo.segments[0]).sort(), shape.segment_keys);
    assert.equal(demo.metadata.simulated, true);
    assert.ok(demo.segments.every((s) => !realTimes.has(s.start) && !realTimes.has(s.end)));
  }
});

test('a slow replay covers the row the student is in, or the one they just jumped to', () => {
  const rows = G.buildTimeline(weather);
  const gapRow = rows.find((r) => r.kind === 'gap' && r.start === 15.8);
  // In the gap: from the lead-in to the gap's end.
  assert.deepEqual(G.stretchAt(rows, 19, null), { from: 14.8, to: 21 });
  // Just jumped to that gap: the player sits in the lead-in, inside the caption before it, and the gap still wins.
  assert.deepEqual(G.stretchAt(rows, 14.8, { from: gapRow.jumpTo, to: gapRow.end }), { from: 14.8, to: 21 });
  // The replay stopped a moment past the end; pressing again repeats the same stretch.
  assert.deepEqual(G.stretchAt(rows, 21.12, { from: 14.8, to: 21 }), { from: 14.8, to: 21 });
  // Played on well past it: the old jump no longer counts.
  assert.deepEqual(G.stretchAt(rows, 22, { from: 14.8, to: 21 }), { from: 21, to: 31.5 });
  // In the 1.4 s pause after "Again slowly.": the sign that just ended, not a blind five seconds.
  assert.deepEqual(G.stretchAt(rows, 36.5, null), { from: 34, to: 35.6 });
  // In a caption: that caption, start to end.
  assert.deepEqual(G.stretchAt(rows, 12, null), { from: 11.6, to: 14.2 });
});

test('with no index a slow replay is the last five seconds, and at the very start there is nothing to replay', () => {
  assert.deepEqual(G.stretchAt([], 12.3456, null), { from: 7.346, to: 12.346 });
  assert.deepEqual(G.stretchAt([], 3, null), { from: 0, to: 3 });
  assert.equal(G.stretchAt([], 0, null), null);
  assert.equal(G.SLOW, 0.5);
});
