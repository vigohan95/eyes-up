const test = require('node:test');
const assert = require('node:assert/strict');
const L = require('./lessons.js');
const G = require('./gaps.js');
const { weather, numbers } = require('./demo-receipts.js');

// A receipt brought in from elsewhere, with nothing saying which video it came from.
function unbound(r, extra = {}) {
  return { ...r, metadata: { simulated: true }, ...extra };
}

function library() {
  const lib = L.create();
  lib.add({ id: 'demo-weather', title: 'Weather', src: 'demo/weather.webm', receipt: weather });
  lib.add({ id: 'demo-numbers', title: 'Numbers', src: 'demo/numbers.webm', receipt: numbers });
  return lib;
}

test('each lesson keeps its own index and notes', () => {
  const lib = library();
  const a = lib.mark('demo-weather', 19);
  const b = lib.mark('demo-numbers', 12);
  assert.equal(a.label, 'No captions 0:15.8–0:21.0');
  assert.equal(a.jumpTo, 14.8);
  assert.equal(b.label, 'No captions 0:11.2–0:14.6');
  assert.equal(b.jumpTo, 10.2);
  assert.deepEqual(lib.get('demo-weather').notes.map((n) => n.at), [19]);
  assert.deepEqual(lib.get('demo-numbers').notes.map((n) => n.at), [12]);
  assert.notEqual(lib.get('demo-weather').timeline, lib.get('demo-numbers').timeline);
});

test('a video without an index records marks by playback time, not another lesson\'s captions', () => {
  const lib = library();
  lib.add({ id: 'other', title: 'My own clip', src: 'blob:x' });
  const n = lib.mark('other', 120);
  assert.equal(n.kind, 'time');
  assert.equal(n.label, 'Marked at 2:00.0');
  assert.equal(n.jumpTo, 119);
  assert.equal(lib.get('demo-weather').notes.length, 0);
});

test('adding the same id twice returns the existing lesson with its notes', () => {
  const lib = library();
  lib.mark('demo-weather', 30);
  const again = lib.add({ id: 'demo-weather', title: 'Weather', src: 'demo/weather.webm' });
  assert.equal(again.notes.length, 1);
  assert.equal(lib.list().length, 2);
});

test('an index made for another lesson is refused even when the length matches', () => {
  const lib = L.create();
  lib.add({ id: 'file:abc:1', title: 'my numbers', src: 'blob:n' });
  lib.setDuration('file:abc:1', 24);
  const r = lib.attachReceipt('file:abc:1', numbers);
  assert.equal(r.ok, false);
  assert.match(r.reason, /different video/);
  assert.equal(lib.attachReceipt('file:abc:1', { ...numbers, metadata: { lesson_id: 'file:abc:1' } }).ok, true);
  assert.doesNotMatch(lib.get('file:abc:1').status, /not verified/);
});

test('an index with no lesson id attaches by length but says it is unverified', () => {
  const lib = L.create();
  lib.add({ id: 'clip', title: 'clip', src: 'blob:y' });
  lib.setDuration('clip', 24);
  assert.equal(lib.attachReceipt('clip', unbound(numbers)).ok, true);
  assert.match(lib.get('clip').status, /Matched by length only, not verified/);
});

test('a receipt for a different-length video is refused', () => {
  const lib = L.create();
  lib.add({ id: 'clip', title: 'clip', src: 'blob:y' });
  assert.deepEqual(lib.setDuration('clip', 24.03), { ok: true });
  const bad = lib.attachReceipt('clip', unbound(weather));
  assert.equal(bad.ok, false);
  assert.match(bad.reason, /40\.0 s video, but this video is 24\.0 s/);
  assert.equal(lib.get('clip').receipt, null);
  assert.equal(lib.mark('clip', 12).kind, 'time');
  assert.equal(lib.attachReceipt('clip', unbound(numbers)).ok, true);
  assert.equal(lib.mark('clip', 12).kind, 'gap');
});

test('a receipt attached before the video loads is dropped if the length turns out wrong', () => {
  const lib = L.create();
  lib.add({ id: 'clip', title: 'clip', src: 'blob:z', receipt: unbound(weather) });
  assert.equal(lib.get('clip').timeline.length, 11);
  const r = lib.setDuration('clip', 12);
  assert.equal(r.ok, false);
  assert.equal(lib.get('clip').receipt, null);
  assert.deepEqual(lib.get('clip').timeline, []);
  assert.match(lib.get('clip').status, /Not attached/);
});

test('small container drift within tolerance still binds', () => {
  const lib = L.create();
  lib.add({ id: 'clip', title: 'clip', src: 'blob:q' });
  lib.setDuration('clip', 40.0 + L.DURATION_TOLERANCE - 0.01);
  assert.equal(lib.attachReceipt('clip', unbound(weather)).ok, true);
});

test('unfinished or malformed receipts are refused', () => {
  const lib = L.create();
  lib.add({ id: 'c', title: 'c' });
  assert.match(lib.attachReceipt('c', { ...weather, status: 'processing' }).reason, /processing/);
  assert.match(lib.attachReceipt('c', { hello: 1 }).reason, /not a translation receipt/);
  assert.match(lib.attachReceipt('c', null).reason, /not a translation receipt/);
});

test('damaged segments are refused and leave the old index in place', () => {
  const lib = L.create();
  lib.add({ id: 'c', title: 'c' });
  lib.setDuration('c', 40);
  assert.equal(lib.attachReceipt('c', unbound(weather)).ok, true);
  const before = lib.get('c').timeline;
  const cases = [
    [[null], /empty/],
    [[{ id: 'x', start: 1, end: 2 }], /id or text/],
    [[{ id: 'x', start: 3, end: 2, text: 't' }], /bad times/],
    [[{ id: 'x', start: 'a', end: 2, text: 't' }], /bad times/],
    [[{ id: 'x', start: 1, end: 128, text: 't' }], /ends at 128\.0 s, past the 40\.0 s video/],
  ];
  for (const [segments, why] of cases) {
    const r = lib.attachReceipt('c', unbound(weather, { id: 'slrtx_other', segments }));
    assert.equal(r.ok, false, JSON.stringify(segments));
    assert.match(r.reason, why);
    assert.equal(lib.get('c').receipt.id, 'slrtx_sim_weather');
    assert.equal(lib.get('c').timeline, before);
  }
});

test('fileKey follows content, not name, size or mtime', async () => {
  const bytes = (n, fill) => new Uint8Array(n).fill(fill);
  const a = new File([bytes(1000, 1)], 'lesson.mp4', { lastModified: 5 });
  const sameMeta = new File([bytes(1000, 2)], 'lesson.mp4', { lastModified: 5 });
  const renamed = new File([bytes(1000, 1)], 'other.mp4', { lastModified: 9 });
  assert.equal(await L.fileKey(a), await L.fileKey(new File([bytes(1000, 1)], 'lesson.mp4', { lastModified: 5 })));
  assert.notEqual(await L.fileKey(a), await L.fileKey(sameMeta));
  assert.equal(await L.fileKey(a), await L.fileKey(renamed));
  assert.match(await L.fileKey(a), /^file:[0-9a-f]{32}:1000$/);
});

test('fileKey sees a one-byte change anywhere in a multi-chunk file', async () => {
  const n = L.HASH_CHUNK * 2 + 100000;
  const base = new Uint8Array(n);
  const key = (b) => L.fileKey(new File([b], 'x.webm', { lastModified: 1 }));
  const k0 = await key(base);
  for (const at of [100000, L.HASH_CHUNK + 5, n - 1]) {
    const edit = base.slice();
    edit[at] = 7;
    assert.notEqual(await key(edit), k0, `byte ${at}`);
  }
  assert.equal(await key(base.slice()), k0);
});

test('a receipt without a numeric length is refused', () => {
  const lib = L.create();
  lib.add({ id: 'c', title: 'c' });
  lib.setDuration('c', 12);
  for (const usage of [{ input_seconds: '40' }, {}, { input_seconds: NaN }, { input_seconds: 0 }]) {
    const r = lib.attachReceipt('c', unbound(weather, { usage }));
    assert.equal(r.ok, false, JSON.stringify(usage));
    assert.match(r.reason, /no video length/);
  }
  const noUsage = unbound(weather);
  delete noUsage.usage;
  assert.equal(lib.attachReceipt('c', noUsage).ok, false);
  assert.equal(lib.get('c').receipt, null);
});

test('an unreadable video length blocks attaching and drops a pending index', () => {
  const lib = L.create();
  lib.add({ id: 'c', title: 'c', receipt: unbound(weather) });
  assert.equal(lib.setDuration('c', Infinity).ok, false);
  assert.equal(lib.get('c').receipt, null);
  assert.match(lib.attachReceipt('c', unbound(weather)).reason, /can't be read/);
  lib.add({ id: 'd', title: 'd' });
  lib.setDuration('d', NaN);
  assert.equal(lib.attachReceipt('d', unbound(weather)).ok, false);
});

test('marks made before a wrong index is dropped fall back to playback time and leave the VTT', () => {
  const lib = L.create();
  lib.add({ id: 'clip', title: 'clip', receipt: unbound(weather) });
  lib.mark('clip', 19);
  lib.mark('clip', 30);
  assert.deepEqual(lib.get('clip').notes.map((n) => n.kind), ['gap', 'segment']);
  lib.setDuration('clip', 12);
  assert.deepEqual(lib.get('clip').notes, [G.timeNote(19), G.timeNote(30)]);
  const marks = L.marksVTT(lib.get('clip'));
  assert.ok(!/weather|snow|No captions/.test(marks));
  assert.ok(marks.includes('Marked at 0:19.0'));
  assert.equal(L.captionsVTT(lib.get('clip')), 'WEBVTT\n');
});

test('re-attaching the same captions under a new id keeps marks', () => {
  const lib = L.create();
  lib.add({ id: 'clip', title: 'clip', receipt: unbound(numbers) });
  lib.setDuration('clip', 24);
  lib.mark('clip', 12);
  assert.equal(lib.attachReceipt('clip', unbound(numbers, { id: 'slrtx_sim_numbers_v2' })).ok, true);
  assert.equal(lib.get('clip').notes[0].kind, 'gap');
});

test('replacing an index with different captions demotes marks even if the id repeats or is missing', () => {
  const lib = L.create();
  lib.add({ id: 'c', title: 'c' });
  lib.setDuration('c', 24);
  assert.equal(lib.attachReceipt('c', unbound(numbers)).ok, true);
  lib.mark('c', 12);
  assert.equal(lib.attachReceipt('c', JSON.parse(JSON.stringify(unbound(numbers)))).ok, true);
  assert.equal(lib.get('c').notes[0].kind, 'gap');
  const shifted = unbound(numbers, { segments: numbers.segments.map((x) => ({ ...x, start: x.start + 1, end: x.end + 1 })) });
  assert.equal(lib.attachReceipt('c', shifted).ok, true);
  assert.deepEqual(lib.get('c').notes, [G.timeNote(12)]);
  lib.mark('c', 3);
  const noId = { ...unbound(numbers), id: undefined };
  assert.equal(lib.attachReceipt('c', noId).ok, true);
  assert.deepEqual(lib.get('c').notes.map((n) => n.kind), ['time', 'time']);
});

test('the same captions with keys in another order count as the same index', () => {
  const lib = L.create();
  lib.add({ id: 'c', title: 'c' });
  lib.setDuration('c', 24);
  lib.attachReceipt('c', unbound(numbers));
  lib.mark('c', 12);
  const reordered = unbound(numbers, { segments: numbers.segments.map((x) => ({ text: x.text, end: x.end, start: x.start, id: x.id })) });
  assert.equal(lib.attachReceipt('c', reordered).ok, true);
  assert.equal(lib.get('c').notes[0].kind, 'gap');
  assert.equal(lib.get('c').notes[0].jumpTo, 10.2);
});

test('a caption clipped to zero length at the end is left out of the VTT', () => {
  const lib = L.create();
  lib.add({ id: 'c', title: 'c' });
  lib.setDuration('c', 40.0004);
  const r = unbound(weather, { segments: [{ id: 'a', start: 1, end: 2, text: 'A.' }, { id: 'z', start: 40.0001, end: 40.3, text: 'Z.' }] });
  assert.equal(lib.attachReceipt('c', r).ok, true);
  const vtt = L.captionsVTT(lib.get('c'));
  assert.equal((vtt.match(/-->/g) || []).length, 1);
  assert.ok(!vtt.includes('Z.'));
});

test('marks still export when the video could not be decoded', () => {
  const lib = L.create();
  lib.add({ id: 'c', title: 'c' });
  lib.mark('c', 3);
  lib.setDuration('c', NaN);
  const cues = L.marksVTT(lib.get('c')).split('\n').filter((l) => l.includes('-->'));
  assert.deepEqual(cues, ['00:00:03.000 --> 00:00:05.000']);
});

test('a decode error after the length was known still keeps marks inside the video', () => {
  const lib = L.create();
  lib.add({ id: 'c', title: 'c' });
  lib.setDuration('c', 40);
  lib.mark('c', 39.8);
  lib.setDuration('c', NaN);
  const cues = L.marksVTT(lib.get('c')).split('\n').filter((l) => l.includes('-->'));
  assert.deepEqual(cues, ['00:00:39.500 --> 00:00:40.000']);
});

test('number search is exact, so 1 or one does not find ten', () => {
  const tl = G.buildTimeline({ segments: [
    { id: 'a', start: 0, end: 1, text: 'Ten.' },
    { id: 'b', start: 2, end: 3, text: 'One more.' },
    { id: 'c', start: 4, end: 5, text: 'Page 12.' },
  ] });
  assert.deepEqual(L.search(tl, 'one').map((r) => r.id), ['b']);
  assert.deepEqual(L.search(tl, '1').map((r) => r.id), ['b']);
  assert.deepEqual(L.search(tl, 'ten').map((r) => r.id), ['a']);
  assert.deepEqual(L.search(tl, '12').map((r) => r.id), ['c']);
});

test('captions VTT never runs past the video', () => {
  const lib = L.create();
  lib.add({ id: 'c', title: 'c' });
  lib.setDuration('c', 40);
  const r = unbound(weather, { segments: [...weather.segments.slice(0, 7), { id: 'late', start: 39.0, end: 40.4, text: 'Bye.' }] });
  assert.equal(lib.attachReceipt('c', r).ok, true);
  const cue = L.captionsVTT(lib.get('c')).split('\n').filter((l) => l.includes('-->')).pop();
  assert.equal(cue, '00:00:39.000 --> 00:00:40.000');
});

test('an index with no captions records marks by time instead of rewinding to 0', () => {
  const lib = L.create();
  lib.add({ id: 'c', title: 'c' });
  lib.setDuration('c', 40);
  assert.equal(lib.attachReceipt('c', unbound(weather, { segments: [] })).ok, true);
  const n = lib.mark('c', 38);
  assert.equal(n.kind, 'time');
  assert.equal(n.jumpTo, 37);
});

test('word search matches word starts and needs every word', () => {
  const tl = library().get('demo-weather').timeline;
  assert.deepEqual(L.search(tl, 'rain').map((r) => r.id), ['sim_w04']);
  assert.deepEqual(L.search(tl, 'RAI').map((r) => r.id), ['sim_w04']);
  assert.deepEqual(L.search(tl, 'ain'), []);
  assert.deepEqual(L.search(tl, 'hands face').map((r) => r.id), ['sim_w03']);
  assert.deepEqual(L.search(tl, 'hands snow'), []);
  assert.deepEqual(L.search(tl, '  '), []);
  assert.equal(L.search(tl, 'snow')[0].jumpTo, 21.0);
});

test('search folds word forms, number words, initialisms and curly quotes', () => {
  const tl = G.buildTimeline({ segments: [
    { id: 'a', start: 0, end: 1, text: 'It was raining.' },
    { id: 'b', start: 2, end: 3, text: 'Count to five.' },
    { id: 'c', start: 4, end: 5, text: 'We use A.S.L. here.' },
    { id: 'd', start: 6, end: 7, text: 'Don’t sign it.' },
    { id: 'e', start: 8, end: 9, text: 'Rain again.' },
    { id: 'f', start: 10, end: 11, text: '5 signs.' },
  ] });
  assert.deepEqual(L.search(tl, 'rain').map((r) => r.id), ['e', 'a']);
  assert.deepEqual(L.search(tl, 'raining').map((r) => r.id), ['a', 'e']);
  assert.deepEqual(L.search(tl, '5').map((r) => r.id), ['b', 'f']);
  assert.deepEqual(L.search(tl, 'five').map((r) => r.id), ['b', 'f']);
  assert.deepEqual(L.search(tl, 'asl').map((r) => r.id), ['c']);
  assert.deepEqual(L.search(tl, "don't").map((r) => r.id), ['d']);
  assert.deepEqual(L.search(tl, 'sign').map((r) => r.id), ['d', 'f']);
});

test('search never returns gap rows or rows from another lesson', () => {
  const lib = library();
  assert.deepEqual(L.search(lib.get('demo-numbers').timeline, 'rain'), []);
  assert.equal(L.search(lib.get('demo-weather').timeline, 'captions').length, 0);
});

test('captions VTT has only captions; marks go in their own VTT', () => {
  const lib = library();
  lib.mark('demo-weather', 12);
  lib.mark('demo-weather', 19);
  const caps = L.captionsVTT(lib.get('demo-weather'));
  assert.equal(caps.split('\n')[0], 'WEBVTT');
  assert.ok(caps.includes('NOTE simulated receipt, invented text'));
  assert.ok(caps.includes('00:00:11.600 --> 00:00:14.200\nFirst, rain.'));
  assert.ok(!caps.includes('Marked') && !caps.includes('No captions'));
  assert.equal(caps.split('\n').filter((l) => l.includes('-->')).length, 8);
  const marks = L.marksVTT(lib.get('demo-weather'));
  assert.deepEqual(marks.split('\n').filter((l) => l.includes('-->')), ['00:00:12.000 --> 00:00:14.000', '00:00:19.000 --> 00:00:21.000']);
  assert.ok(marks.includes('No captions 0:15.8–0:21.0'));
});

test('a mark near the end stays inside the video', () => {
  const lib = library();
  lib.setDuration('demo-weather', 40);
  lib.mark('demo-weather', 39.9);
  const cue = L.marksVTT(lib.get('demo-weather')).split('\n').find((l) => l.includes('-->'));
  assert.equal(cue, '00:00:39.500 --> 00:00:40.000');
});

test('VTT escapes markup and arrows', () => {
  const lib = L.create();
  lib.add({ id: 'x', title: 'x', receipt: { status: 'completed', segments: [{ id: 's', start: 0, end: 1, text: 'a <b> & c --> d' }], usage: { input_seconds: 3 } } });
  const vtt = L.captionsVTT(lib.get('x'));
  assert.ok(vtt.includes('a &lt;b&gt; &amp; c --&gt; d'));
  assert.ok(!vtt.includes('NOTE'));
});

test('vttTime handles hours and ms rounding', () => {
  assert.equal(L.vttTime(3723.4567), '01:02:03.457');
  assert.equal(L.vttTime(0), '00:00:00.000');
});
