const test = require('node:test');
const assert = require('node:assert/strict');
const { create } = require('./recorder.js');

function camera(options = {}) {
  const events = [];
  const clips = [];
  const devices = [];
  const requests = [];
  const track = { stopped: false, stop() { this.stopped = true; } };
  const stream = { getTracks: () => [track] };
  class Recorder {
    constructor() { devices.push(this); }
    start() { this.state = 'recording'; }
    stop() { this.state = 'inactive'; }
    chunk(text) { this.ondataavailable({ data: new Blob([text], { type: 'video/webm' }) }); }
  }
  const control = create({
    Recorder, getMedia: async (constraints) => { requests.push(constraints); return stream; },
    onState: (state) => events.push(state),
    onClip: (entry) => clips.push(entry),
    ...options,
  });
  return { control, track, events, clips, requests, devices };
}

test('video only, one capture at a time, all chunks including the final one at the original timestamp', async () => {
  const { control, track, devices, events, requests, clips } = camera();
  await control.start('lesson', 19.257);
  await control.start('other', 2);
  assert.deepEqual(requests, [{ video: true, audio: false }]);
  assert.deepEqual(events, ['requesting', 'recording']);
  const [r] = devices;
  r.chunk('a');
  control.stop();
  control.stop();
  assert.ok(track.stopped);
  assert.equal(clips.length, 0);
  r.chunk('b');
  r.onstop();
  assert.equal(clips.length, 1);
  const [{ lessonId, at, clip }] = clips;
  assert.deepEqual([lessonId, at, clip.type, await clip.text()], ['lesson', 19.257, 'video/webm', 'ab']);
  assert.equal(events.at(-1), 'idle');
});

test('cancelling a permission request stops the late stream without activating it', async () => {
  const pending = Promise.withResolvers();
  const { control, events, devices } = camera({ getMedia: () => pending.promise });
  const start = control.start('A', 0);
  control.cancel();
  let stopped = false;
  pending.resolve({ getTracks: () => [{ stop() { stopped = true; } }] });
  await start;
  assert.ok(stopped);
  assert.equal(devices.length, 0);
  assert.deepEqual(events, ['requesting', 'idle']);
});

test('switching or deleting while stop is pending invalidates its final event, even after restart', async () => {
  const { control, devices, clips, events } = camera();
  await control.start('A', 3);
  control.stop();
  control.cancel();
  await control.start('B', 6);
  devices[0].chunk('stale');
  devices[0].onstop();
  assert.equal(events.at(-1), 'recording');
  control.stop();
  devices[1].chunk('keep');
  devices[1].onstop();
  assert.deepEqual(clips.map((x) => x.lessonId), ['B']);
});

test('discard closes the camera and ignores buffered data', async () => {
  const { control, devices, clips, track } = camera();
  await control.start('A', 3);
  devices[0].chunk('discard');
  control.cancel();
  devices[0].onstop();
  assert.ok(track.stopped);
  assert.equal(clips.length, 0);
});

test('permission or recorder setup failure leaves no active camera', async () => {
  const denied = camera({ getMedia: async () => { throw new Error('denied'); } });
  await denied.control.start('A', 1);
  assert.equal(denied.events.at(-1), 'error');
  const broken = camera({ Recorder: class { start() { throw new Error('unsupported'); } } });
  await broken.control.start('B', 1);
  assert.ok(broken.track.stopped);
  assert.equal(broken.events.at(-1), 'error');
});

test('empty clips, capture errors and unexpected camera loss never save', async () => {
  for (const scenario of ['empty', 'error', 'lost']) {
    const { control, devices, clips, events, track } = camera();
    await control.start('A', 0);
    const [r] = devices;
    if (scenario === 'empty') control.stop();
    else r.chunk('interrupted');
    if (scenario === 'error') r.onerror();
    r.onstop();
    assert.ok(track.stopped);
    assert.equal(clips.length, 0);
    assert.equal(events.at(-1), 'error');
  }
});

test('time limit ends capture and saves the signed question at zero', async () => {
  const { control, devices, track, clips } = camera({ limitMs: 5 });
  await control.start('A', 0);
  devices[0].chunk('ok');
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.ok(track.stopped);
  devices[0].onstop();
  assert.equal(clips[0].at, 0);
});

test('a saved clip is named after its lesson and the moment it was asked at', () => {
  const { clipName } = require('./recorder.js');
  assert.equal(clipName('The water cycle (Sign-Speak avatar, real index)', 73.4, 'video/webm;codecs=vp9'), 'The_water_cycle_Sign-Speak_avatar_real_index-question-at-1m13s.webm');
  assert.equal(clipName('bio week 3.mp4', 5, 'video/mp4'), 'bio_week_3-question-at-0m05s.mp4');
  assert.equal(clipName('课.mov', 0, ''), 'lesson-question-at-0m00s.webm');
  assert.equal(clipName('Ch. 3 Weather', 61, 'video/webm'), 'Ch._3_Weather-question-at-1m01s.webm');
});
