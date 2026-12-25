const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const root = process.env.IRIS_ROOT ? path.resolve(process.env.IRIS_ROOT) : __dirname;
const load = name => require(path.join(root, name + '.js'));
const source = name => fs.readFileSync(path.join(root, name), 'utf8');
const G = load('gaps'), L = load('lessons'), demo = load('demo-receipts');
const tick = () => new Promise(resolve => setImmediate(resolve));
const original = [12, 19].map(t => G.markConfused([], G.buildTimeline(demo.weather), t)[0]);
const right = () => ({ ...structuredClone(demo.weather), metadata: { lesson_id: 'file:one', simulated: true } });
function wrong() {
  const r = right();
  delete r.metadata.lesson_id;
  r.usage.input_seconds = 45;
  return r;
}

function fixture({demoNotes = false} = {}) {
  function element() {
    return {
      events: {}, children: [], dataset: {}, classList: { toggle() {}, add() {}, remove() {} }, value: '',
      addEventListener(type, fn) { this.events[type] = fn; },
      replaceChildren(...items) { this.children = items; },
      getAttribute(key) { return this[key]; },
      append() {}, querySelectorAll() { return []; }, pause() {}, load() {}
    };
  }
  const nodes = new Map();
  const id = key => {
    if (!nodes.has(key)) nodes.set(key, element());
    return nodes.get(key);
  };
  const read = Promise.withResolvers();
  const writes = [];
  let wiped = false;
  const db = {
    read: async key => wiped ? [] : key === 'file:one' || (demoNotes && key === 'demo-weather') ? read.promise : [],
    add: async entry => writes.push(entry.note), clear: async () => { writes.length = 0; wiped = true; return 1; }, refresh: async () => 0, heard: () => true
  };
  const document = Object.assign(element(), {getElementById: id, createElement: element});
  const window = Object.assign(element(), {GapJump: G, Lessons: L, DEMO_RECEIPTS: demo, BroadcastChannel: true});
  const context = vm.createContext({
    window, document, Option: function () {}, Blob, URL, setInterval, clearInterval, setTimeout, clearTimeout,
    BroadcastChannel: class { postMessage() {} },
    GapJump: G, Notebook: {...load('notebook'), create: () => db}, QuestionRecorder: load('recorder')
  });
  const run = js => vm.runInContext(js, context);
  run(source('questions.js'));
  run(source('index.html').split('<script>').at(-1).split('</script>')[0]);
  run("lib.add({id:'file:one',title:'First',src:'blob:first'});select('file:one')");
  const lesson = run('lib.get(current)');
  const player = id('player');
  return {
    id, lesson, writes, run,
    async read() {
      read.resolve(structuredClone(original).map(note => ({note})));
      await tick();
    },
    async attach(receipt) {
      await id('receipt').events.change({target: {files: [{text: async () => JSON.stringify(receipt)}]}});
    },
    metadata(duration = 40) {
      player.duration = duration;
      player.readyState = 1;
      player.events.loadedmetadata();
    },
    mark(t) {
      assert.equal(id('confused').disabled, false);
      player.currentTime = t;
      id('confused').events.click();
    },
    clear: () => id('delete-all').events.click(),
    remoteClear: async () => { wiped = true; writes.length = 0; run("changes.onmessage({data:{cleared:2}})"); await tick(); }
  };
}

function check(c, notes) {
  assert.deepEqual([...c.lesson.notes], notes);
  assert.deepEqual(c.id('notes').children.map(row => +row.dataset.jump), notes.map(n => n.jumpTo));
  assert.equal(L.marksVTT(c.lesson), L.marksVTT({...c.lesson, notes}));
}

const orders = ['RIM', 'IRM', 'IMR', 'RMI', 'MRI', 'MIR'];
for (const order of orders) {
  for (const valid of [true, false]) {
    test(order + (valid ? ' correct index, no second attach' : ' reject 45s then repair'), async () => {
      const c = fixture();
      for (const step of order) {
        if (step === 'R') await c.read();
        if (step === 'I') await c.attach(valid ? right() : wrong());
        if (step === 'M') c.metadata();
      }
      if (!valid) {
        assert.equal(c.lesson.receipt, null);
        assert.match(c.id('status').textContent, /45\.0 s video, but this video is 40\.0 s/);
        check(c, original.map(n => G.timeNote(n.at)));
        await c.attach(right());
      }
      assert.equal(c.lesson.receipt.metadata.lesson_id, 'file:one');
      check(c, original);
      assert.ok(!c.lesson.pendingNotes);
    });
  }
}

for (const method of ['clear', 'remoteClear']) {
  for (const when of ['before read', 'before length', 'after rejection', 'after repair']) {
    test(method + ' ' + when + ' leaves only the new mark', async () => {
      const c = fixture();
      await c.attach(wrong());
      if (when === 'before read') await c[method]();
      await c.read();
      if (when === 'before length') await c[method]();
      c.metadata();
      if (when === 'after rejection') await c[method]();
      await c.attach(right());
      if (when === 'after repair') await c[method]();
      check(c, []);
      assert.ok(!c.lesson.pendingNotes);
      c.mark(25);
      await c.attach(right());
      check(c, c.writes);
      assert.equal(c.writes.length, 1);
      assert.equal(c.writes[0].at, 25);
    });
  }
}

test('no speculative captions in exports or in a new stored mark', async () => {
  const c = fixture();
  await c.read();
  await c.attach(wrong());
  assert.equal(c.id('timeline').children.length, 0);
  assert.equal(L.captionsVTT(c.lesson), 'WEBVTT\n');
  check(c, original.map(n => G.timeNote(n.at)));
  c.mark(19);
  assert.deepEqual(c.writes, [G.timeNote(19)]);
  c.metadata();
  c.mark(25);
  await c.attach(right());
  check(c, [...original, G.timeNote(19), G.timeNote(25)]);
});

test('a later valid index wins before metadata, a malformed one cannot overwrite it', async () => {
  const c = fixture();
  await c.read();
  await c.attach(wrong());
  await c.attach(right());
  await c.attach({ ...right(), metadata: { lesson_id: 'other' } });
  assert.match(c.id('status').textContent, /different video/);
  c.metadata();
  check(c, original);
});

test('a failed decode and retry retain the original anchors', async () => {
  const c = fixture();
  await c.attach(right());
  await c.read();
  c.id('player').events.error();
  assert.equal(c.lesson.receipt, null);
  check(c, original.map(n => G.timeNote(n.at)));
  c.metadata();
  await c.attach(right());
  check(c, original);
});

test('a pending index and old marks stay with their own lesson', async () => {
  const c = fixture();
  await c.read();
  await c.attach(right());
  c.run("lib.add({id:'file:two',title:'Second',src:'blob:second'});select('file:two')");
  await tick();
  c.metadata();
  assert.equal(c.run('lib.get(current).receipt'), null);
  assert.equal(c.id('notes').children.length, 0);
  c.run("select('file:one')");
  c.metadata();
  check(c, original);
});

for (const duration of [40, 24]) {
  test('early import on a bundled lesson checks both indexes against ' + duration + 's', async () => {
    const c = fixture({demoNotes: true});
    await c.read();
    c.run("select('demo-weather')");
    const lesson = c.run('lib.get(current)');
    const bad = wrong();
    for (const segment of bad.segments) segment.text = 'Wrong 45s';
    await c.attach(bad);
    assert.doesNotMatch(L.captionsVTT(lesson), /Wrong 45s/);
    c.mark(12);
    assert.doesNotMatch(c.writes[0].label, /Wrong 45s/);
    c.metadata(duration);
    assert.match(c.id('status').textContent, /45\.0 s video/);
    if (duration === 40) {
      assert.equal(lesson.receipt.id, demo.weather.id);
      check({...c, lesson}, [...original, original[0]]);
    } else {
      assert.equal(lesson.receipt, null);
      check({...c, lesson}, [12,19,12].map(G.timeNote));
    }
  });
}

for (const remove of [false, true]) {
  test('decode error after validation, delete=' + remove, async () => {
    const c = fixture();
    await c.read();
    await c.attach(right());
    c.metadata();
    check(c, original);
    c.mark(12);
    c.id('player').events.error();
    check(c, [12,19,12].map(G.timeNote));
    if (remove) await c.clear();
    c.metadata();
    c.mark(25);
    await c.attach(right());
    check(c, remove ? [G.timeNote(25)] : [...original, original[0], G.timeNote(25)]);
  });
}

function sameLengthWrong() {
  const r = right();
  delete r.metadata.lesson_id;
  for (const segment of r.segments) segment.text = 'Wrong 40s';
  return r;
}

for (const order of orders) {
  test(order + ' a same-length wrong index cannot use up the saved anchors', async () => {
    const c = fixture();
    for (const step of order) {
      if (step === 'R') await c.read();
      if (step === 'I') await c.attach(sameLengthWrong());
      if (step === 'M') c.metadata();
    }
    check(c, [G.timeNote(12), original[1]]);
    await c.attach(right());
    check(c, original);
  });
}

test('a bundled lesson recovers its anchors after a same-length wrong index', async () => {
  const c = fixture({demoNotes: true});
  await c.read();
  c.run("select('demo-weather')");
  const lesson = c.run('lib.get(current)');
  c.metadata();
  check({...c, lesson}, original);
  await c.attach({...sameLengthWrong(), metadata: {simulated: true}});
  check({...c, lesson}, [G.timeNote(12), original[1]]);
  await c.attach(structuredClone(demo.weather));
  check({...c, lesson}, original);
});

test('a mark made before a decode error keeps its anchor for the retry', async () => {
  const c = fixture({demoNotes: true});
  await c.read();
  c.run("select('demo-weather')");
  const lesson = c.run('lib.get(current)');
  await c.attach(wrong());
  c.mark(12);
  c.id('player').events.error();
  c.metadata();
  await c.attach(structuredClone(demo.weather));
  check({...c, lesson}, [...original, original[0]]);
  assert.deepEqual(c.id('notes').children.map(row => +row.dataset.jump), [11.6, 14.8, 11.6]);
});

test('re-attaching the same index keeps marks made next to caption edges', async () => {
  const c = fixture();
  await c.read();
  await c.attach(right());
  c.metadata();
  for (const t of [11.5999, 15.7999, 20.9997, 33.9997]) c.mark(t);
  const before = [...c.lesson.notes];
  await c.attach(right());
  check(c, before);
});

test('picking a file again after it failed to decode loads it again', async () => {
  const c = fixture();
  const file = Object.assign(new Blob(['weather']), {name: 'weather.webm'});
  const pick = () => c.id('pick').events.change({target: {files: [file], value: ''}});
  await pick();
  const lesson = c.run('lib.get(current)');
  const first = lesson.src;
  c.id('player').events.error();
  assert.ok(Number.isNaN(lesson.duration));
  await pick();
  assert.notEqual(lesson.src, first);
  assert.equal(c.id('player').src, lesson.src);
  assert.equal(lesson.duration, null);
});

test('a delete heard while storage is still opening keeps the lesson locked', async () => {
  const c = fixture();
  c.metadata();
  c.run("changes.onmessage({data:{cleared:2}})");
  await tick();
  assert.equal(c.lesson.loaded, false);
  assert.equal(c.id('confused').disabled, true);
  await c.read();
  assert.equal(c.lesson.loaded, true);
  assert.equal(c.id('confused').disabled, false);
});

test('a bundled lesson that failed to decode gets its index back after switching away', async () => {
  const c = fixture({demoNotes: true});
  await c.read();
  c.run("select('demo-weather')");
  const lesson = c.run('lib.get(current)');
  c.metadata();
  check({...c, lesson}, original);
  c.id('player').events.error();
  assert.equal(lesson.receipt, null);
  c.run("select('demo-numbers')");
  c.run("select('demo-weather')");
  c.metadata();
  assert.equal(lesson.receipt.id, demo.weather.id);
  check({...c, lesson}, original);
});
