// Drives index.html in a private headless Chrome with real <video> playback and real file inputs.
//   node ui-check.mjs <evidence-dir>
// PAGE_URL=http://127.0.0.1:8000/ runs the same checks against a copy on a plain static host (no helper).
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';

const here = path.dirname(fileURLToPath(import.meta.url));
const outDir = path.resolve(process.argv[2] || path.join(here, '..', 'evidence', 'ui-check'));
fs.mkdirSync(outDir, { recursive: true });
const receipts = createRequire(import.meta.url)('./demo-receipts.js');
for (const [k, r] of Object.entries(receipts)) {
  fs.writeFileSync(path.join(outDir, `${k}.receipt.json`), JSON.stringify(r, null, 1));
  // Same index with no lesson_id, as if it came from an older export.
  fs.writeFileSync(path.join(outDir, `${k}-unbound.receipt.json`), JSON.stringify({ ...r, metadata: { simulated: true } }, null, 1));
}
fs.writeFileSync(path.join(outDir, 'numbers-old.receipt.json'), JSON.stringify({ ...receipts.numbers, id: 'slrtx_sim_numbers_old', metadata: { simulated: true } }, null, 1));

const CHROME = process.env.CHROME || { darwin: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', linux: '/usr/bin/google-chrome' }[process.platform] || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
// spawn() on a missing binary dies with a bare ENOENT stack; say what to do instead.
if (!fs.existsSync(CHROME)) { console.error(`Chrome was not found at ${CHROME}. Set CHROME to the path of Chrome or Chromium and run this again.`); process.exit(1); }
// Each run starts with empty site data. Only Chrome's test pattern reaches the recorder.
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'iris5-ui-'));
const chrome = spawn(CHROME, [
  '--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`,
  '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream',
  '--disable-background-networking', '--disable-sync', '--no-default-browser-check',
  ...(process.env.IRIS_SINGLE_PROCESS ? ['--disable-gpu', '--in-process-gpu', '--single-process'] : []),
  '--allow-file-access-from-files', '--autoplay-policy=no-user-gesture-required',
  '--window-size=1280,1000', '--no-first-run', 'about:blank',
], { stdio: 'ignore' });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const lines = [];
const fails = [];
const log = (s) => { lines.push(s); console.log(s); };
const expect = (name, ok, got) => { log(`${ok ? 'ok  ' : 'FAIL'} ${name}: ${JSON.stringify(got)}`); if (!ok) fails.push(name); };
const near = (a, b, tol = 0.15) => typeof a === 'number' && Math.abs(a - b) <= tol;

async function connect() {
  for (let i = 0; i < 50; i++) {
    try {
      const port = parseInt(fs.readFileSync(path.join(profile, 'DevToolsActivePort'), 'utf8'), 10);
      const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      const page = list.find((t) => t.type === 'page');
      if (page) return page;
    } catch {}
    await sleep(200);
  }
  throw new Error('chrome did not start');
}

const timeout = setTimeout(() => chrome.kill(), 90000);
const page = await connect().catch((err) => { clearTimeout(timeout); chrome.kill(); throw err; });
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((r) => { ws.onopen = r; });
let seq = 0;
const wait = new Map();
const outbound = [];
const hosted = process.env.PAGE_URL ? new URL(process.env.PAGE_URL) : null;
ws.onclose = () => {
  for (const [, reject] of wait.values()) reject(new Error('Chrome disconnected'));
  wait.clear();
};
ws.onmessage = (e) => {
  const m = JSON.parse(e.data);
  if (m.method === 'Network.requestWillBeSent' && /^https?:/.test(m.params.request.url)) outbound.push(`${m.params.request.method} ${m.params.request.url}`);
  if (m.id && wait.has(m.id)) { const [ok, bad] = wait.get(m.id); wait.delete(m.id); m.error ? bad(new Error(m.error.message)) : ok(m.result); }
};
const send = (method, params = {}) => new Promise((ok, bad) => {
  if (ws.readyState !== WebSocket.OPEN) return bad(new Error('Chrome disconnected'));
  const i = ++seq;
  wait.set(i, [ok, bad]);
  ws.send(JSON.stringify({ id: i, method, params }));
});
async function js(expr) {
  const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) throw new Error(`${expr}\n${JSON.stringify(r.exceptionDetails)}`);
  return r.result.value;
}
async function until(expr, ms = 8000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await js(expr)) return true; await sleep(100); }
  return false;
}
// Click something that seeks, then report where the real player landed. Prints what the page asked for and what the player reports.
const clickSeek = async (selectorExpr) => {
  const s = await js(`new Promise((r) => {
    const v = document.getElementById('player');
    const t0 = performance.now();
    let set;
    v.addEventListener('seeked', () => { v.pause(); r({ set, landed: v.currentTime, ms: Math.round(performance.now() - t0) }); }, { once: true });
    ${selectorExpr}.click();
    set = v.currentTime;
  })`);
  log(`seek set ${s.set} landed ${s.landed} after ${s.ms} ms`);
  // The page plays after a jump, so on a stalled machine the player has already run on a little by the time seeked gets here.
  // That is playback, not a wrong jump: count it as landing where the page asked, as long as it is no further on than the time that passed.
  // Most of that time on a real host is the seek itself, with nothing playing, so the allowance stops at 0.35 s however long the seek took.
  return s.landed >= s.set - 0.03 && s.landed - s.set <= Math.min(s.ms / 1000, 0.35) + 0.03 ? s.set : s.landed;
};
const seekTo = (t) => js(`new Promise((r) => {
  const v = document.getElementById('player'); v.pause();
  v.addEventListener('seeked', () => r(v.currentTime), { once: true });
  v.currentTime = ${t};
})`);
const mark = () => js(`(document.getElementById('confused').click(), [...document.querySelectorAll('#notes li')].map((li) => [li.textContent, +li.dataset.jump]))`);
const state = () => js(`({
  lesson: document.getElementById('lesson').value,
  status: document.getElementById('status').textContent,
  warn: document.getElementById('status').classList.contains('warn'),
  gaps: [...document.querySelectorAll('#timeline li.gap')].map((li) => li.dataset.start + '-' + li.dataset.end),
  rows: document.querySelectorAll('#timeline li').length,
  notes: [...document.querySelectorAll('#notes li')].map((li) => li.textContent),
  duration: document.getElementById('player').duration,
})`);
const chooseLesson = (id) => js(`(() => { const s = document.getElementById('lesson'); s.value = ${JSON.stringify(id)}; s.dispatchEvent(new Event('change')); })()`);
async function setFile(inputId, file) {
  const { root } = await send('DOM.getDocument');
  const { nodeId } = await send('DOM.querySelector', { nodeId: root.nodeId, selector: `#${inputId}` });
  await send('DOM.setFileInputFiles', { nodeId, files: [file] });
}
// Exactly what the window shows, nothing below the fold.
async function view(name) {
  const r = await send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(path.join(outDir, name), Buffer.from(r.data, 'base64'));
  log(`shot ${name}`);
}
async function shot(name) {
  const r = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true });
  fs.writeFileSync(path.join(outDir, name), Buffer.from(r.data, 'base64'));
  log(`shot ${name}`);
}
const ready = (lesson) => until(`document.getElementById('lesson')?.value === ${JSON.stringify(lesson)} && document.getElementById('player').readyState >= 1 && document.getElementById('player').dataset.lesson === ${JSON.stringify(lesson)} && !document.getElementById('confused').disabled`);
async function reload() {
  const loaded = new Promise((resolve) => {
    ws.addEventListener('message', function onLoad(e) {
      if (JSON.parse(e.data).method !== 'Page.loadEventFired') return;
      ws.removeEventListener('message', onLoad);
      resolve();
    });
  });
  await send('Page.reload');
  await loaded;
  // The page opens on the water cycle lesson; most checks here are written against the weather one.
  if (!await ready(await js(`window.DEMO_RECEIPTS.water.metadata.lesson_id`))) throw new Error('page did not reload');
  await chooseLesson('demo-weather');
  if (!await ready('demo-weather')) throw new Error('weather did not reload');
}

try {
  await send('Page.enable');
  await send('DOM.enable');
  await send('Network.enable');
  if (!hosted) await send('Network.setBlockedURLs', { urls: ['http://*', 'https://*'] });
  await send('Page.navigate', { url: hosted ? hosted.href : pathToFileURL(path.join(here, 'index.html')).href });
  await until(`!!window.DEMO_RECEIPTS?.water`);
  expect('the page opens on the lesson with the real index', await ready(await js(`window.DEMO_RECEIPTS.water.metadata.lesson_id`)), await js(`document.getElementById('lesson').selectedOptions[0]?.text`));
  const tryLine = await js(`(() => { const t = $('try').getBoundingClientRect(); return { text: $('try').textContent, above: t.bottom <= $('player').getBoundingClientRect().top, top: Math.round(t.top) }; })()`);
  expect('first screen says what to try, above the video, naming the gap of the lesson on screen', tryLine.text === 'Keep watching the signer. Press M when you miss something. Try the striped 5.6-second gap, then press S to replay it slowly.' && tryLine.above && tryLine.top >= 0, tryLine);
  await chooseLesson('demo-weather');
  expect('weather video loads', await ready('demo-weather'), true);
  expect('the line above the video follows the lesson', /Try the striped 5\.2-second gap/.test(await js(`$('try').textContent`)), await js(`$('try').textContent`));
  let s = await state();
  expect('weather gaps', s.gaps.join(',') === '9-11.6,15.8-21,31.5-34', s.gaps);
  expect('weather duration from real player', near(s.duration, 40, 0.2), s.duration);
  // The empty-list text must be real text a screen reader meets once, dark enough to read.
  const emptyText = await js(`(() => {
    const lum = (el) => { const [r, g, b] = getComputedStyle(el).color.match(/[0-9.]+/g).map((v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
    return ['notes', 'questions'].map((id) => { const p = $(id + '-empty'); return {
      tag: p?.tagName, text: p?.textContent, shown: Boolean(p) && !p.hidden,
      pseudo: getComputedStyle($(id), '::before').content, contrast: p ? 1.05 / (lum(p) + 0.05) : 0 }; });
  })()`);
  expect('empty notes and questions say so in plain text, contrast 4.5 or more', emptyText.every((e) => e.tag === 'P' && e.text === 'Nothing yet.' && e.shown && e.pseudo === 'none' && e.contrast >= 4.5), emptyText);
  expect('the add-a-lesson summary shows the same focus ring as buttons', await js(`[...document.styleSheets[0].cssRules].some((r) => /#add summary:focus-visible/.test(r.selectorText || '') && r.style.outlineWidth === '3px')`), 'rule');
  expect('gap wording', await js(`document.querySelector('#timeline li.gap[data-start="15.8"]').textContent`) === '0:15.8No captions for 5.2 seconds. Replay the original video.', 'checked');
  expect('no "missed" anywhere on page', await js(`!/missed/i.test(document.body.innerText)`), true);

  expect('click 15.8 gap row -> player at 14.8', near(await clickSeek(`document.querySelector('#timeline li.gap[data-start="15.8"]')`), 14.8), 'seeked');
  await seekTo(19);
  let notes = await mark();
  expect('mark at 19s in weather', notes.length === 1 && notes[0][0] === '0:19.0No captions 0:15.8–0:21.0' && notes[0][1] === 14.8, notes);

  await js(`(() => { const q = document.getElementById('q'); q.value = 'rain'; q.dispatchEvent(new Event('input')); })()`);
  const hits = await js(`[...document.querySelectorAll('#hits li')].map((li) => li.textContent)`);
  expect('search "rain" in weather', hits.length === 1 && hits[0] === '0:11.6First, rain.', hits);
  expect('click hit -> player at 11.6', near(await clickSeek(`document.querySelector('#hits li')`), 11.6), 'seeked');
  expect('a first note hides only its own empty text', await js(`$('notes-empty').hidden && !$('questions-empty').hidden`), true);
  await shot('weather.png');

  // A long index on a laptop screen: the row being played must come into view on its own, without moving the video.
  const waterId = await js(`window.DEMO_RECEIPTS.water.metadata.lesson_id`);
  await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
  await chooseLesson(waterId);
  expect('water cycle video loads', await ready(waterId), true);
  const waterGap = await js(`+document.querySelector('#timeline li.gap').dataset.jump`);
  expect('click the first no-caption row of the water cycle -> real player lands on its jump time', near(await clickSeek(`document.querySelector('#timeline li.gap')`), waterGap, 0.03), waterGap);
  const nowRow = () => js(`(() => { const li = document.querySelector('#timeline li.now'); if (!li) return null; const r = li.getBoundingClientRect(); const b = $('timeline').getBoundingClientRect();
    return { start: +li.dataset.start, inBox: r.top >= b.top - 1 && r.bottom <= b.bottom + 1, onScreen: r.top >= 0 && r.bottom <= innerHeight, pageY: scrollY, boxY: $('timeline').scrollTop }; })()`);
  await seekTo(56.3);
  let row = await nowRow();
  expect('jump to 0:56 brings its index row into view, page not scrolled', row && near(row.start, 56.1, 0.2) && row.inBox && row.onScreen && row.pageY === 0 && row.boxY > 0, row);
  await seekTo(1);
  row = await nowRow();
  expect('back at the start the index scrolls back up', row && row.inBox && row.onScreen && row.boxY === 0, row);
  // A student reading further down the index keeps their place while the lesson plays on.
  await js(`(() => { const rows = $('timeline').children; rows[rows.length - 1].focus(); })()`);
  const held = await js(`$('timeline').scrollTop`);
  await seekTo(8);
  expect('index does not move while the student is in it', held > 0 && await js(`$('timeline').scrollTop`) === held, held);
  // Once they stop for six seconds the row being played is caught up, without waiting for the next row.
  await js(`$('timeline').dispatchEvent(new Event('wheel'))`);
  const second = await js(`+$('timeline').children[1].dataset.start`);
  await seekTo(second + 0.2);
  const holding = await js(`[$('timeline').scrollTop, document.querySelector('#timeline li.now') === $('timeline').children[1]]`);
  expect('a row near the top starts playing and the index still holds', holding[0] === held && holding[1], holding);
  await sleep(6200);
  await seekTo(second + 0.4);
  expect('index catches up with the same row after the student stops reading', await js(`$('timeline').scrollTop <= $('timeline').children[1].offsetTop`), await js(`$('timeline').scrollTop`));
  await js(`($('timeline').dispatchEvent(new Event('wheel')), $('timeline').scrollTop = ${held})`);
  // Jumping from the index by keyboard leaves focus on that row; the index must go back to following.
  await js(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))`);
  await sleep(300);
  await seekTo(1);
  expect('after Enter on an index row the index follows again', await js(`$('timeline').scrollTop`) === 0, await js(`[$('timeline').scrollTop, document.activeElement.textContent.slice(0, 12)]`));
  // A short window (a laptop at 200% zoom) has no room for a boxed index; it goes back to one page that scrolls.
  await send('Emulation.setDeviceMetricsOverride', { width: 960, height: 540, deviceScaleFactor: 1, mobile: false });
  const flat = await js(`[getComputedStyle(document.querySelectorAll('section')[1]).position, getComputedStyle($('timeline')).overflowY, $('timeline').scrollHeight <= $('timeline').clientHeight + 1]`);
  expect('short window: index is not boxed and nothing is cut off', flat[0] === 'static' && flat[1] === 'visible' && flat[2], flat);
  // With search results open too, every index row must still be reachable by scrolling the page.
  await js(`(() => { const q = $('q'); q.value = 'the'; q.dispatchEvent(new Event('input')); })()`);
  const reach = await js(`(() => { const last = $('timeline').lastElementChild.getBoundingClientRect(); const sec = document.querySelectorAll('section')[1];
    return { hits: $('hits').children.length, lastRowBottom: Math.round(last.bottom + scrollY), pageHeight: document.documentElement.scrollHeight, sectionOverflow: getComputedStyle(sec).overflowY, rightEdge: Math.round(last.right), width: innerWidth }; })()`);
  expect('short window with search results: last index row is inside the page', reach.hits > 3 && reach.lastRowBottom <= reach.pageHeight && reach.sectionOverflow === 'visible' && reach.rightEdge <= reach.width, reach);
  await shot('short-960x540-whole-page.png');
  await view('short-960x540.png');
  // Just tall enough to box the index: the right column must end inside the window and scroll inside itself.
  await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 660, deviceScaleFactor: 1, mobile: false });
  const boxed = await js(`(() => { const sec = document.querySelectorAll('section')[1]; const r = sec.getBoundingClientRect(); sec.scrollTop = sec.scrollHeight;
    const last = $('timeline').lastElementChild.getBoundingClientRect(); const box = $('timeline'); box.scrollTop = box.scrollHeight; const after = $('timeline').lastElementChild.getBoundingClientRect();
    return { bottom: Math.round(r.bottom), height: innerHeight, lastRowBottom: Math.round(after.bottom), pageY: scrollY }; })()`);
  expect('boxed index with search results: column ends inside the window and its last row can be reached', boxed.bottom <= boxed.height && boxed.lastRowBottom <= boxed.height, boxed);
  await js(`(() => { document.querySelectorAll('section')[1].scrollTop = 0; $('timeline').scrollTop = 0; })()`);
  await send('Emulation.setDeviceMetricsOverride', { width: 1920, height: 1080, deviceScaleFactor: 1, mobile: false });
  const full = await js(`(() => { const [l, r] = [...document.querySelectorAll('section')].map((s) => s.getBoundingClientRect()); const box = $('timeline').getBoundingClientRect();
    return { left: Math.round(l.bottom), right: Math.round(r.bottom), indexBottom: Math.round(box.bottom), indexHeight: Math.round(box.height), height: innerHeight, sideways: document.documentElement.scrollWidth > innerWidth }; })()`);
  expect('1920x1080 with search results: both columns end inside the window', full.left <= full.height && full.right <= full.height && full.indexBottom <= full.height && full.indexHeight >= 160 && !full.sideways, full);
  await view('full-1920x1080.png');
  await js(`(() => { const q = $('q'); q.value = ''; q.dispatchEvent(new Event('input')); document.querySelectorAll('section')[1].scrollTop = 0; })()`);
  // A wide, short laptop window (1920x1080 at 125%): video, buttons and the first note share the screen.
  await send('Emulation.setDeviceMetricsOverride', { width: 1536, height: 730, deviceScaleFactor: 1, mobile: false });
  await seekTo(16.4);
  const noteCount = (await mark()).length;
  const wide = await js(`(() => { const b = (id) => Math.round(document.querySelector(id).getBoundingClientRect().bottom); return { player: b('#player'), button: b('#confused'), note: b('#notes li'), height: innerHeight, pageY: scrollY }; })()`);
  expect('wide short window: video, buttons and a new note fit on one screen', noteCount > 0 && wide.pageY === 0 && wide.note <= wide.height, wide);
  // The narrowed video keeps its shape and sits in the middle; the camera preview and question playback use the same box.
  const boxes = await js(`(() => { const col = document.querySelector('section').getBoundingClientRect(); return ['player', 'camera', 'question-player'].map((id) => { const v = $(id); const was = v.hidden; v.hidden = false; const r = v.getBoundingClientRect(); v.hidden = was;
    return { id, left: Math.round(r.left - col.left), right: Math.round(col.right - r.right), ratio: +(r.width / r.height).toFixed(2) }; }); })()`);
  expect('wide short window: lesson, camera and question videos are centred 16:9 boxes', boxes.every((b) => Math.abs(b.left - b.right) <= 1 && b.left > 20 && Math.abs(b.ratio - 1.78) <= 0.01), boxes);
  await shot('wide-1536x730.png');
  const print = await js(`[...document.styleSheets[0].cssRules].some((r) => r.media?.mediaText === 'print' && /max-height: none/.test(r.cssText))`);
  expect('printing does not cut the index to one screen', print, 'rule');
  expect('links and form controls share the 3px focus ring', await js(`[...document.styleSheets[0].cssRules].some((r) => /a:focus-visible/.test(r.selectorText || '') && /input:focus-visible/.test(r.selectorText || '') && r.style.outlineWidth === '3px')`), 'rule');
  const thin = await js(`(() => { const li = document.querySelector('#timeline li.gap.short'); return li ? Math.round(li.getBoundingClientRect().height) : null; })()`);
  expect('thin no-caption rows are at least 24px tall', thin >= 24, thin);
  // The thin row and the words on it must agree about which side of 4 seconds a stretch is on.
  const edge = await js(`(() => { const l = lib.get(current); const keep = l.timeline;
    l.timeline = [{ kind: 'gap', start: 1, end: 4.97, length: 3.97, jumpTo: 0, text: 'long wording' }]; renderTimeline();
    const li = $('timeline').firstChild; const out = [li.className, li.textContent]; l.timeline = keep; renderTimeline(); return out; })()`);
  expect('a 3.97 s stretch is not drawn thin while reading 4.0 s', !(edge[0].includes('short') && edge[1].includes('4.0 s')), edge);
  await js(`document.activeElement.blur()`);
  await send('Emulation.clearDeviceMetricsOverride');

  await chooseLesson('demo-numbers');
  expect('numbers video loads', await ready('demo-numbers'), true);
  s = await state();
  expect('numbers has its own gaps', s.gaps.join(',') === '11.2-14.6,20.3-24', s.gaps);
  expect('numbers starts with no notes', s.notes.length === 0, s.notes);
  expect('search "rain" finds nothing in numbers', await js(`document.querySelectorAll('#hits li').length`) === 0, 'kept query, 0 hits');
  await seekTo(12);
  notes = await mark();
  expect('mark at 12s in numbers', notes.length === 1 && notes[0][0] === '0:12.0No captions 0:11.2–0:14.6', notes);

  const clips = path.join(here, 'demo');
  await setFile('pick', path.join(clips, 'unindexed.webm'));
  const localId = await js(`new Promise((r) => { const t = setInterval(() => { const v = document.getElementById('lesson').value; if (v.startsWith('file:')) { clearInterval(t); r(v); } }, 50); })`);
  const localTitle = await js(`document.getElementById('lesson').selectedOptions[0].textContent`);
  expect('local file becomes its own lesson keyed by content', /^file:[0-9a-f]{32}:57751$/.test(localId) && localTitle === 'unindexed.webm', [localId, localTitle]);
  expect('local video loads', await ready(localId), true);
  s = await state();
  expect('no index yet, no rows, no notes', s.rows === 0 && s.notes.length === 0 && /No index yet/.test(s.status), s);
  await seekTo(5);
  notes = await mark();
  expect('mark without index is by time', notes.length === 1 && notes[0][0] === '0:05.0Marked at 0:05.0' && notes[0][1] === 4, notes);

  await setFile('receipt', path.join(outDir, 'weather-unbound.receipt.json'));
  await until(`document.getElementById('status').classList.contains('warn')`);
  s = await state();
  expect('weather index refused for 12 s clip', s.warn && /40\.0 s video, but this video is 12\.0 s/.test(s.status) && s.rows === 0, s.status);
  await shot('mismatch.png');

  await setFile('pick', path.join(clips, 'numbers.webm'));
  await until(`document.getElementById('lesson').value.startsWith('file:') && document.getElementById('lesson').value !== ${JSON.stringify(localId)}`);
  const numId = await js(`document.getElementById('lesson').value`);
  expect('own numbers file loads', await ready(numId), true);

  // Slow the read down so the switch lands while the index file is still loading.
  await js(`(() => { const orig = Blob.prototype.text; window.__origText = orig; Blob.prototype.text = function () { return new Promise((r) => setTimeout(() => r(orig.call(this)), 600)); }; })()`);
  await setFile('receipt', path.join(outDir, 'numbers.receipt.json'));
  await chooseLesson('demo-numbers');
  await until(`/changed while it was loading/.test(document.getElementById('status').textContent)`, 3000);
  s = await state();
  expect('index read during a switch is ignored', s.lesson === 'demo-numbers' && s.warn && /changed while it was loading/.test(s.status), s.status);
  await js(`Blob.prototype.text = window.__origText`);
  await chooseLesson(numId);
  await ready(numId);
  s = await state();
  expect('the video it started on is still unindexed', s.rows === 0 && /No index yet/.test(s.status), s.status);
  await setFile('receipt', path.join(outDir, 'numbers.receipt.json'));
  await until(`/different video/.test(document.getElementById('status').textContent)`);
  s = await state();
  expect('demo lesson index refused on own 24 s file despite same length', s.warn && s.rows === 0, s.status);

  // Old index read slowly, student goes away and back, attaches the right one; the old one must not win.
  await js(`(() => { const orig = window.__origText; Blob.prototype.text = function () { Blob.prototype.text = orig; return new Promise((r) => setTimeout(() => r(orig.call(this)), 800)); }; })()`);
  await setFile('receipt', path.join(outDir, 'numbers-old.receipt.json'));
  await chooseLesson('demo-numbers');
  await chooseLesson(numId);
  await ready(numId);
  await setFile('receipt', path.join(outDir, 'numbers-unbound.receipt.json'));
  await until(`document.querySelectorAll('#timeline li').length > 0`);
  await sleep(1200);
  s = await state();
  const rid = await js(`lib.get(${JSON.stringify(numId)}).receipt && lib.get(${JSON.stringify(numId)}).receipt.id`);
  await js(`(() => { const orig = Blob.prototype.arrayBuffer; Blob.prototype.arrayBuffer = function () { Blob.prototype.arrayBuffer = orig; return new Promise((r) => setTimeout(() => r(orig.call(this)), 800)); }; })()`);
  await setFile('pick', path.join(clips, 'unindexed.webm'));
  await setFile('pick', path.join(clips, 'numbers.webm'));
  await sleep(1500);
  expect('a slow earlier pick does not pull the page back', await js(`document.getElementById('lesson').value`) === numId, 'stayed on numbers file');
  expect('late old index does not overwrite the newer one', rid === 'slrtx_sim_numbers' && !s.warn && s.gaps.join(',') === '11.2-14.6,20.3-24' && /not verified/.test(s.status), [rid, s.status]);

  // A failed read must not leave the page stuck in "opening".
  await js(`(() => { const orig = Blob.prototype.arrayBuffer; Blob.prototype.arrayBuffer = function () { Blob.prototype.arrayBuffer = orig; return Promise.reject(new DOMException('test', 'NotReadableError')); }; })()`);
  await setFile('pick', path.join(clips, 'unindexed.webm'));
  await until(`/Couldn't read/.test(document.getElementById('status').textContent)`, 3000);
  const failMsg = await js(`document.getElementById('status').textContent`);
  await chooseLesson('demo-numbers');
  await chooseLesson(numId);
  await ready(numId);
  await setFile('receipt', path.join(outDir, 'numbers-unbound.receipt.json'));
  await sleep(500);
  s = await state();
  expect('after a failed read, indexes attach again', /Couldn't read unindexed\.webm/.test(failMsg) && !s.warn && s.rows > 0, [failMsg, s.status]);

  // A file that is not a video: no length, so an index is refused.
  await setFile('pick', path.join(outDir, 'weather.receipt.json'));
  await until(`/can't be played/.test(document.getElementById('status').textContent)`, 5000);
  await setFile('receipt', path.join(outDir, 'weather-unbound.receipt.json'));
  await until(`/can't be read/.test(document.getElementById('status').textContent)`, 3000);
  s = await state();
  expect('index refused on a video that will not play', s.warn && s.rows === 0 && /can't be read/.test(s.status), s.status);
  await chooseLesson(numId);
  await ready(numId);

  // Picking by hand while a video opens cancels it: the new lesson takes indexes and keeps its status.
  await js(`(() => { const orig = Blob.prototype.arrayBuffer; Blob.prototype.arrayBuffer = function () { Blob.prototype.arrayBuffer = orig; return new Promise((_, bad) => setTimeout(() => bad(new DOMException('test', 'NotReadableError')), 800)); }; })()`);
  await setFile('pick', path.join(clips, 'weather.webm'));
  await chooseLesson(localId);
  await ready(localId);
  await setFile('receipt', path.join(outDir, 'numbers-old.receipt.json'));
  await sleep(1200);
  s = await state();
  expect('manual switch cancels a pending open; late failure stays hidden', s.lesson === localId && /24\.0 s video, but this video is 12\.0 s/.test(s.status), s.status);
  await chooseLesson(numId);
  await ready(numId);

  // An index chosen while another video is still opening must not land on the old one.
  await js(`(() => { const orig = Blob.prototype.arrayBuffer; Blob.prototype.arrayBuffer = function () { Blob.prototype.arrayBuffer = orig; return new Promise((r) => setTimeout(() => r(orig.call(this)), 800)); }; })()`);
  await setFile('pick', path.join(clips, 'unindexed.webm'));
  await setFile('receipt', path.join(outDir, 'numbers-old.receipt.json'));
  await until(`/finish opening/.test(document.getElementById('status').textContent)`, 3000);
  const busy = await js(`document.getElementById('status').textContent`);
  await until(`document.getElementById('lesson').value === ${JSON.stringify(localId)}`, 4000);
  const rid2 = await js(`lib.get(${JSON.stringify(numId)}).receipt.id`);
  expect('index chosen while a video opens is refused, old lesson untouched', /finish opening/.test(busy) && rid2 === 'slrtx_sim_numbers' && (await state()).rows === 0, [busy, rid2]);

  await chooseLesson(localId);
  await ready(localId);
  s = await state();
  expect('local clip keeps only its own time note', s.notes.length === 1 && s.notes[0] === '0:05.0Marked at 0:05.0' && s.rows === 0, s.notes);

  await chooseLesson('demo-weather');
  expect('back to weather', await ready('demo-weather'), true);
  s = await state();
  expect('weather notes unchanged after switching', s.notes.length === 1 && s.notes[0] === '0:19.0No captions 0:15.8–0:21.0', s.notes);
  await seekTo(38);
  expect('click weather note -> player at 14.8', near(await clickSeek(`document.querySelector('#notes li')`), 14.8), 'seeked');

  await seekTo(38);
  await js(`document.querySelector('#notes li').focus()`);
  const seeked = js(`new Promise((r) => { const v = document.getElementById('player'); v.addEventListener('seeked', () => { v.pause(); r(v.currentTime); }, { once: true }); })`);
  for (const type of ['rawKeyDown', 'keyUp']) await send('Input.dispatchKeyEvent', { type, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
  expect('Enter on focused note -> player at 14.8', near(await seeked, 14.8), 'keyboard');
  await seekTo(38);
  await js(`document.querySelector('#notes li').focus()`);
  const spaced = js(`Promise.race([new Promise((r) => { const v = document.getElementById('player'); v.addEventListener('seeked', () => { v.pause(); r(v.currentTime); }, { once: true }); }), new Promise((r) => setTimeout(() => r(null), 1500))])`);
  for (const type of ['rawKeyDown', 'keyUp']) await send('Input.dispatchKeyEvent', { type, key: ' ', code: 'Space', windowsVirtualKeyCode: 32 });
  expect('Space on focused note -> player at 14.8', near(await spaced, 14.8), 'keyboard');

  const caps = await js(`fetch(document.getElementById('vtt-captions').href).then((r) => r.text())`);
  const marks = await js(`fetch(document.getElementById('vtt-marks').href).then((r) => r.text())`);
  fs.writeFileSync(path.join(outDir, 'weather-captions.vtt'), caps);
  fs.writeFileSync(path.join(outDir, 'weather-marks.vtt'), marks);
  const names = await js(`[document.getElementById('vtt-captions').download, document.getElementById('vtt-marks').download]`);
  expect('captions vtt has only weather captions', caps.startsWith('WEBVTT') && caps.includes('00:00:11.600 --> 00:00:14.200\nFirst, rain.') && !caps.includes('No captions') && !caps.includes('Numbers') && names[0] === 'Weather_signs_simulated-captions.vtt', names[0]);
  expect('marks vtt has only my weather mark', marks.includes('00:00:19.000 --> 00:00:21.000\nNo captions 0:15.8–0:21.0') && (marks.match(/-->/g) || []).length === 1 && names[1] === 'Weather_signs_simulated-marks.vtt', names[1]);
  await shot('weather-after.png');

  await reload();
  s = await state();
  expect('weather note survives reload with the same gap', s.notes.length === 1 && s.notes[0] === '0:19.0No captions 0:15.8–0:21.0', s.notes);
  expect('restored mark is back in VTT', await js(`fetch($('vtt-marks').href).then(r => r.text()).then(t => t.includes('00:00:19.000 --> 00:00:21.000'))`), 'weather mark');
  await setFile('pick', path.join(clips, 'unindexed.webm'));
  await ready(localId);
  s = await state();
  expect('reopening the same file restores only its own mark', s.notes.length === 1 && s.notes[0] === '0:05.0Marked at 0:05.0', s.notes);
  expect('local retention and deletion are explained', await js(`['this browser', 'until', 'delete', 'never uploaded'].every(t => document.querySelector('.privacy').innerText.toLowerCase().includes(t))`), 'privacy');
  if (!hosted) expect('helper button is not shown when the page is opened as a file', await js(`document.getElementById('make-index').hidden && document.getElementById('index-note').hidden && !/Make an index/.test(document.querySelector('.privacy').textContent)`), 'hidden');
  else {
    await until(`!document.getElementById('index-note').hidden`);
    expect('on a static host the privacy line never mentions Make an index, panel still closed', await js(`!document.getElementById('add').open && !/Make an index/.test(document.querySelector('.privacy').textContent)`), 'closed');
    await js(`document.getElementById('add').open = true`);
    const note = await js(`document.getElementById('index-note').textContent`);
    expect('on a static host the panel offers no button and says the bundled lessons still work', /without the local helper/.test(note) && /bundled lessons work right away/.test(note) && await js(`document.getElementById('make-index').hidden && !document.getElementById('index-note').hidden`), note);
    expect('and the privacy line no longer points at a button that is not there', await js(`document.getElementById('upload-note').textContent`) === 'Videos are never uploaded from this copy of the page.', await js(`document.getElementById('upload-note').textContent`));
    await js(`document.getElementById('add').scrollIntoView()`);
    await view('static-panel.png');
    await js(`document.getElementById('add').open = false`);
  }
  await mark();
  await js(`$('delete-all')?.click()`);
  expect('one click clears marks and rebuilds the download', await until(`(async () => !$('notes').children.length && !/-->/.test(await fetch($('vtt-marks').href).then(r => r.text())))()`, 2000), 'empty');
  await reload();
  await chooseLesson('demo-numbers');
  await ready('demo-numbers');
  expect('deletion also cleared a lesson never opened in this session', (await state()).notes.length === 0, 'numbers');

  // Hold only the app's metadata callback. The real decoder, file inputs and IndexedDB still run.
  const localWeather = path.join(clips, 'weather.webm');
  await setFile('pick', localWeather);
  if (!await until("current.startsWith('file:') && lib.get(current).loaded && video.readyState >= 1")) throw Error('weather file not loaded');
  const weatherKey = await js('current');
  const exact = path.join(outDir, 'weather-local.json');
  const wrong = path.join(outDir, 'weather-45.json');
  fs.writeFileSync(exact, JSON.stringify({ ...receipts.weather, metadata: { simulated: true, lesson_id: weatherKey } }));
  fs.writeFileSync(wrong, JSON.stringify({ ...receipts.weather, metadata: { simulated: true }, usage: { input_seconds: 45 } }));
  await setFile('receipt', exact);
  if (!await until('lib.get(current).receipt !== null')) throw Error('initial index not accepted');
  for (const at of [12, 19]) {
    await seekTo(at);
    await mark();
  }
  const anchors = () => js("[...$('notes').children].map(li => +li.dataset.jump)");
  const storedJumps = () => js('notebook.read(current).then(rows => rows.map(r => r.note.jumpTo))');
  const storedBefore = await storedJumps();
  expect('local anchors committed to IndexedDB', storedBefore.join() === '11.6,14.8', storedBefore);
  for (const mode of ['valid', 'wrong', 'delete']) {
    await reload();
    await js("video.addEventListener('loadedmetadata', e => { e.stopImmediatePropagation(); window.held = true; }, {once:true, capture:true})");
    await setFile('pick', localWeather);
    if (!await ready(weatherKey) || !await until('window.held && lib.get(current).duration === null')) throw Error('metadata was not held');
    const savedTimes = await anchors();
    expect('time marks before metadata ' + mode, savedTimes.join() === '11,18', savedTimes);
    await setFile('receipt', mode === 'valid' ? exact : wrong);
    if (!await until('lib.get(current).pendingReceipt || !!lib.get(current).receipt')) throw Error('index not read');
    const rows = (await state()).rows;
    expect('no premature caption rows ' + mode, rows === 0, rows);
    await js("video.dispatchEvent(new Event('loadedmetadata'))");
    if (mode !== 'valid') {
      const rejection = await state();
      expect('45 s rejected against actual video ' + mode, rejection.warn && /45\.0 s video, but this video is 40\.0 s/.test(rejection.status) && rejection.rows === 0, rejection.status);
      if (mode === 'delete') {
        await js("$('delete-all').click()");
        if (!await until("!$('delete-all').disabled")) throw Error('deletion not finished');
      }
      await setFile('receipt', exact);
      if (!await until('!!lib.get(current).receipt')) throw Error('valid retry not accepted');
    }
    const restored = await anchors();
    const vtt = await js("fetch($('vtt-marks').href).then(r => r.text())");
    if (mode === 'delete') {
      const disk = await storedJumps();
      expect('retry after deletion leaves no marks on page, disk or VTT', !restored.length && !disk.length && !vtt.includes('-->'), [restored, disk, vtt]);
    } else {
      const actual = [];
      for (const index of [0, 1]) actual.push(await clickSeek("document.querySelectorAll('#notes li')[" + index + "]"));
      expect('real player jumps after ' + mode, restored.join() === '11.6,14.8' && near(actual[0], 11.6, 0.03) && near(actual[1], 14.8, 0.03), actual);
      expect('restored VTT after ' + mode, vtt.includes('First, rain.') && vtt.includes('No captions 0:15.8–0:21.0'), vtt);
    }
  }
  await reload();
  await setFile('pick', localWeather);
  if (!await ready(weatherKey)) throw Error('weather file not reopened');
  await setFile('receipt', exact);
  if (!await until('!!lib.get(current).receipt')) throw Error('reopen failed');
  expect('deletion persists across reopening file and index', !(await anchors()).length && !(await storedJumps()).length, await anchors());


  await chooseLesson('demo-weather');
  await ready('demo-weather');
  await seekTo(19.25);
  const click = (id) => js(`$(${JSON.stringify(id)}).click()`);
  const recording = () => until(`$('camera').srcObject && $('camera').readyState >= 2 && !$('finish').disabled`);
  const questionCount = () => js(`$('questions').children.length`);
  const recordButton = await js(`!!$('record-question') && !$('record-question').disabled`);
  expect('signed question available on a playable lesson', recordButton, recordButton);
  if (!recordButton) throw new Error('cannot test recording');
  await js(`video.play().then(() => { window.anchor = video.currentTime; $('record-question').click(); })`);
  const live = await recording();
  expect('asking while playing pauses the lesson and shows a live preview', live && await js('video.paused'), await js(`$('record-status').textContent`));
  if (!live) throw new Error('no camera preview');
  const anchor = await js('window.anchor');
  const tracks = await js(`(window.tracks = $('camera').srcObject.getTracks()).map(t => t.kind)`);
  expect('real MediaRecorder gets video only', tracks.join() === 'video', tracks);
  await shot('recording.png');
  await seekTo(33);
  await sleep(900);
  await click('finish');
  expect('clip saved with original timestamp, camera released', await until(`$('questions').children.length === 1 && tracks.every(t => t.readyState === 'ended') && !$('camera').srcObject && $('questions').innerText.includes(G.fmt(anchor))`), anchor);
  await js(`document.querySelector('#questions .replay').click()`);
  expect('question decodes and plays without moving lesson', await until(`$('question-player').currentTime > 0 && $('question-player').videoWidth > 0 && video.paused && video.currentTime === 33`), 'separate players');
  const back = await clickSeek(`document.querySelector('#questions .original')`);
  expect('lesson returns to the exact question time, without the mark rewind', near(back, anchor, 0.03) && await js(`$('question-player').paused`), [back, anchor]);
  await shot('question.png');
  await chooseLesson('demo-numbers');
  await ready('demo-numbers');
  expect('switching hides the clip and releases its player', await questionCount() === 0 && await js(`!$('question-player').hasAttribute('src')`), 'numbers');
  await reload();
  expect('signed question survives reload', await questionCount() === 1, await questionCount());
  const kept = await js(`(() => {
    const click = HTMLAnchorElement.prototype.click;
    const make = URL.createObjectURL;
    let name = null;
    let blob = null;
    HTMLAnchorElement.prototype.click = function () { name = this.download; };
    URL.createObjectURL = (b) => { blob = b; return make.call(URL, b); };
    try { document.querySelector('#questions .keep').click(); } finally { HTMLAnchorElement.prototype.click = click; URL.createObjectURL = make; }
    return [name, blob === lib.get(current).questions[0].clip && blob.size > 0, $('record-status').textContent];
  })()`);
  expect('a signed question can be saved as a file named after its lesson and time', /^Weather_signs_simulated-question-at-0m\d\ds\.(webm|mp4)$/.test(kept[0]) && kept[1] && kept[2].includes(kept[0]), kept);
  const stored = await js(`new Promise((resolve, reject) => {
    const req = indexedDB.open('iris5-notes');
    req.onsuccess = () => {
      const db = req.result;
      const all = db.transaction('entries').objectStore('entries').getAll();
      all.onsuccess = () => resolve(all.result.map(e => [e.lessonId, e.at, e.clip instanceof Blob && e.clip.size > 0, Object.keys(e).sort()]));
      all.onerror = () => reject(all.error);
      db.close();
    };
    req.onerror = () => reject(req.error);
  })`);
  expect('only the question blob and anchor are stored, no lesson or receipt', stored.length === 1 && stored[0][0] === 'demo-weather' && near(stored[0][1], anchor, 0.03) && stored[0][2] && stored[0][3].join() === 'at,clip,lessonId', stored);
  await js(`document.querySelector('#questions .replay').click()`);
  expect('reloaded IndexedDB clip plays', await until(`$('question-player').currentTime > 0 && $('question-player').videoWidth > 0`), 'decoded');
  const keptWhilePlaying = await js(`(() => {
    const click = HTMLAnchorElement.prototype.click;
    HTMLAnchorElement.prototype.click = function () {};
    try { document.querySelector('#questions .keep').click(); } finally { HTMLAnchorElement.prototype.click = click; }
    return $('record-status').textContent;
  })()`);
  expect('saving while the question is on screen still says where the file went', keptWhilePlaying.startsWith('Saved to this device as Weather_signs_simulated-question-at-0m'), keptWhilePlaying);
  const replayStatus = await js(`(async () => {
    const play = document.querySelector('#questions .replay');
    play.click();
    play.click();
    await new Promise(resolve => setTimeout(resolve, 200));
    return $('record-status').textContent;
  })()`);
  expect('a cancelled play does not overwrite the next replay status', replayStatus.includes('0:19.'), replayStatus);
  await click('record-question');
  await recording();
  await js(`window.discarded = $('camera').srcObject.getVideoTracks()[0]`);
  await click('discard');
  await sleep(250);
  expect('discard closes camera without saving', await questionCount() === 1 && await js("discarded.readyState === 'ended'"), 'discard');
  await mark();
  await js(`(() => {
    const frame = document.createElement('iframe');
    frame.src = location.href;
    document.body.append(frame);
    window.peer = frame.contentWindow;
  })()`);
  // The second page opens on the water cycle too; bring it to the lesson being cleared.
  await until(`peer.document.readyState === 'complete' && !!peer.document.getElementById('lesson')?.value`);
  await js(`(() => { const s = peer.document.getElementById('lesson'); s.value = 'demo-weather'; s.dispatchEvent(new peer.Event('change')); })()`);
  const peerReady = await until(`peer.document.querySelector('#questions .replay') && peer.document.querySelector('#notes li')`);
  if (peerReady) await js(`peer.document.querySelector('#questions .replay').click()`);
  expect('second open page can view this lesson before clearing', peerReady && await until(`peer.document.querySelector('#question-player').currentTime > 0`), peerReady);
  await click('record-question');
  await recording();
  await js(`window.activeTrack = $('camera').srcObject.getVideoTracks()[0]`);
  await click('delete-all');
  expect('deletion cancels capture and releases both videos', await until(`!$('delete-all').disabled && activeTrack.readyState === 'ended' && !$('question-player').hasAttribute('src') && !$('questions').children.length && !$('notes').children.length`), 'cleared');
  expect('deletion clears playback, questions and marks on another open page', await until(`!peer.document.querySelector('#question-player').hasAttribute('src') && !peer.document.querySelector('#questions li, #notes li')`, 2000), 'second page');
  // Two connections stand in for two tabs: one deletes while the other still holds a pending save.
  const race = await js(`(async () => {
    const a = Notebook.create(), b = Notebook.create();
    await b.refresh();
    await a.clear();
    const late = await b.add({ lessonId: 'race', note: GapJump.timeNote(12) }).then(() => 'saved', () => 'refused');
    await b.refresh();
    const fresh = await b.add({ lessonId: 'race', note: GapJump.timeNote(25) }).then(() => 'saved', () => 'refused');
    const left = (await a.read('race')).map((e) => e.note.at);
    const epoch = await a.clear();
    return [late, fresh, left, [epoch - 1, epoch, epoch + 1].map((e) => a.heard(e))];
  })()`);
  expect('a save started before another tab deleted never comes back', JSON.stringify(race.slice(0, 3)) === '["refused","saved",[25]]', race);
  expect('a delete notice older than the last delete is ignored', JSON.stringify(race[3]) === '[false,false,true]', race[3]);
  // A tab still opening its storage hears one delete, then reads the count after a second one.
  const opening = await js(`(async () => {
    const a = Notebook.create();
    await a.refresh();
    const b = Notebook.create();
    b.heard(await a.clear());
    const second = await a.clear();
    await b.read('race');
    const heard = b.heard(second);
    const saved = await b.add({ lessonId: 'race', note: GapJump.timeNote(12) }).then(() => 'saved', () => 'refused');
    const left = (await a.read('race')).length;
    await a.clear();
    return [heard, saved, left];
  })()`);
  // Whether the second notice is news depends on which finished first; the save must land either way.
  expect('a tab that opened during two deletes can still save', JSON.stringify(opening.slice(1)) === '["saved",1]', opening);
  await reload();
  expect('no clip or mark returns after deletion', await questionCount() === 0 && (await state()).notes.length === 0, 'empty');
  await setFile('pick', path.join(clips, 'unindexed.webm'));
  await ready(localId);
  await seekTo(4.75);
  await click('record-question');
  await recording();
  await sleep(650);
  await click('finish');
  expect('a local question confirms saving after storage commits', await until(`$('questions').children.length === 1 && /saved/i.test($('record-status').textContent)`, 1500), await js(`$('record-status').textContent`));
  await reload();
  expect('demo does not inherit a local recording', await questionCount() === 0, 'weather');
  await setFile('pick', path.join(clips, 'unindexed.webm'));
  await ready(localId);
  expect('reopening the same local file restores the clip without an index', await questionCount() === 1 && near(await clickSeek(`document.querySelector('#questions .original')`), 4.75, 0.03), '4.75s');
  await send('Emulation.setDeviceMetricsOverride', { width: 375, height: 760, deviceScaleFactor: 1, mobile: true });
  expect('recording controls and playback fit on a phone', await js(`document.documentElement.scrollWidth <= innerWidth`), await js(`[document.documentElement.scrollWidth, innerWidth]`));
  await shot('question-mobile.png');
  await send('Emulation.clearDeviceMetricsOverride');
  await click('delete-all');
  await until(`!$('delete-all').disabled`);
  await js(`navigator.mediaDevices.getUserMedia = () => new Promise(resolve => { window.grant = resolve; })`);
  await click('record-question');
  await chooseLesson('demo-numbers');
  await ready('demo-numbers');
  await js(`grant({ getTracks: () => [{ stop() { window.lateClosed = true; } }] })`);
  expect('switching lessons cancels delayed permission without attaching a clip', await until(`window.lateClosed && !$('camera').srcObject && !$('record-question').disabled`) && await questionCount() === 0, 'late camera closed');
  await js(`navigator.mediaDevices.getUserMedia = async () => { throw new DOMException('test', 'NotAllowedError'); }`);
  await click('record-question');
  expect('permission denial explains how to retry and leaves notes usable', await until(`/camera/i.test($('record-status').textContent) && !$('record-question').disabled && !$('confused').disabled`) && (await mark()).length === 1, 'camera denied');

  // Keys a student can hit without looking down: M marks, S replays only the current stretch at half speed.
  const key = async (k) => {
    for (const type of ['keyDown', 'keyUp']) await send('Input.dispatchKeyEvent', { type, key: k, code: `Key${k.toUpperCase()}`, windowsVirtualKeyCode: k.toUpperCase().charCodeAt(0), ...(type === 'keyDown' ? { text: k } : {}) });
  };
  // The camera stand-ins from the checks above are done with.
  await js(`delete navigator.mediaDevices.getUserMedia`);
  await chooseLesson('demo-weather');
  await ready('demo-weather');
  await click('delete-all');
  await until(`!$('delete-all').disabled && !$('confused').disabled`);
  expect('both buttons show their key', await js(`['confused', 'slow'].map((id) => $(id).querySelector('kbd').textContent + $(id).getAttribute('aria-keyshortcuts')).join()`) === 'MM,SS', await js(`$('confused').textContent + ' | ' + $('slow').textContent`));
  await seekTo(19);
  await js(`document.activeElement.blur()`);
  await key('m');
  const keyed = await js(`({ notes: [...document.querySelectorAll('#notes li')].map((li) => li.textContent), flash: $('player').classList.contains('marked') })`);
  expect('M marks the moment and rings the video, no click', keyed.notes.length === 1 && keyed.notes[0] === '0:19.0No captions 0:15.8–0:21.0' && keyed.flash, keyed);
  expect('the ring goes away by itself', await until(`!$('player').classList.contains('marked')`, 1500), 'cleared');
  await js(`$('q').focus()`);
  await key('m');
  await key('s');
  expect('in the search box M and S are just letters', await js(`$('q').value === 'ms' && document.querySelectorAll('#notes li').length === 1 && $('player').playbackRate === 1 && $('player').paused`), await js(`$('q').value`));
  await js(`(() => { const q = $('q'); q.value = ''; q.dispatchEvent(new Event('input')); q.blur(); })()`);
  expect('click the 9.0 gap row -> player at 8.0', near(await clickSeek(`document.querySelector('#timeline li.gap[data-start="9"]')`), 8), 'seeked');
  await key('s');
  await until(`!$('player').seeking && !$('player').paused`, 2000);
  const slowed = await js(`({ rate: $('player').playbackRate, paused: $('player').paused, at: $('player').currentTime, note: $('slow-note').hidden ? null : $('slow-note').textContent, ring: $('player').classList.contains('slow') })`);
  expect('S replays the stretch just clicked at half speed and says so', slowed.rate === 0.5 && !slowed.paused && slowed.at >= 7.97 && slowed.at < 9 && slowed.note === 'Half speed, 0:08.0–0:11.6' && slowed.ring, slowed);
  await view('slow.png');
  // Skip ahead inside the stretch so the check doesn't sit through all of it.
  await js(`new Promise((r) => { const v = $('player'); v.addEventListener('seeked', r, { once: true }); v.currentTime = 11.2; })`);
  expect('moving inside the stretch keeps half speed', await js(`$('player').playbackRate`) === 0.5, 'kept');
  const stopped = await until(`$('player').paused`, 4000);
  const after = await js(`({ at: $('player').currentTime, rate: $('player').playbackRate, note: $('slow-note').hidden, ring: $('player').classList.contains('slow') })`);
  expect('the slow replay stops at the end of the stretch and normal speed is back', stopped && after.at >= 11.6 && after.at <= 11.9 && after.rate === 1 && after.note && !after.ring, after);
  await key('s');
  await until(`!$('player').seeking && !$('player').paused`, 2000);
  const again = await js(`({ rate: $('player').playbackRate, at: $('player').currentTime })`);
  expect('S again repeats the same stretch, not the next row', again.rate === 0.5 && again.at >= 7.97 && again.at < 9, again);
  await key('m');
  const both = await js(`({ shadow: getComputedStyle($('player')).boxShadow, slow: $('player').classList.contains('slow'), notes: document.querySelectorAll('#notes li').length })`);
  expect('M during a slow replay still shows its own ring, a double one', both.slow && both.notes === 2 && /rgb\(179, 38, 30\)/.test(both.shadow) && /rgb\(255, 255, 255\)/.test(both.shadow), both);
  const said = await js(`$('status').textContent`);
  await setFile('receipt', path.join(outDir, 'numbers.receipt.json'));
  await until(`$('status').textContent !== ${JSON.stringify(said)}`);
  expect('a wrong index refused during a slow replay leaves the replay running', await js(`$('player').playbackRate === 0.5 && !$('slow-note').hidden && $('status').classList.contains('warn')`), await js(`[$('player').playbackRate, $('status').textContent]`));
  expect('a plain click on a row goes back to normal speed', near(await clickSeek(`document.querySelector('#timeline li[data-start="11.6"]')`), 11.6) && await js(`$('player').playbackRate === 1 && $('slow-note').hidden`), await js(`$('player').playbackRate`));
  await clickSeek(`document.querySelector('#timeline li.gap[data-start="9"]')`);
  await key('s');
  await until(`!$('player').seeking && !$('player').paused && $('player').playbackRate === 0.5`, 2000);
  await click('record-question');
  await recording();
  expect('starting a signed question ends the slow replay', await js(`$('player').playbackRate === 1 && $('slow-note').hidden && !$('player').classList.contains('slow')`), await js(`[$('player').playbackRate, $('slow-note').hidden]`));
  await key('m');
  await key('s');
  expect('M and S do nothing while a question is being recorded', await js(`document.querySelectorAll('#notes li').length === 2 && $('player').playbackRate === 1 && $('player').paused`), await js(`$('record-status').textContent`));
  await click('discard');
  await until(`!$('record-question').hidden`);
  await click('keys');
  await key('m');
  await key('s');
  expect('with shortcuts switched off the keys do nothing and the key labels go', await js(`document.querySelectorAll('#notes li').length === 2 && $('player').playbackRate === 1 && $('player').paused && [...document.querySelectorAll('button kbd')].every((k) => k.hidden)`), await js(`$('keys').checked`));
  expect('with shortcuts switched off a screen reader is not told about M and S', await js(`!$('confused').hasAttribute('aria-keyshortcuts') && !$('slow').hasAttribute('aria-keyshortcuts')`), await js(`[$('confused').getAttribute('aria-keyshortcuts'), $('slow').getAttribute('aria-keyshortcuts')]`));
  expect('with shortcuts switched off the line above the video names the buttons, not the keys', await js(`!/Press M|press S/.test($('try').textContent) && /I didn't get this/.test($('try').textContent) && /Replay slowly/.test($('try').textContent)`), await js(`$('try').textContent`));
  // A mouse click on the box leaves focus on it; the keys have to work straight after.
  await js(`$('keys').focus(); $('keys').click()`);
  await seekTo(36.5);
  const focused = await js(`document.activeElement.id`);
  await key('s');
  await until(`!$('player').seeking && !$('player').paused`, 2000);
  expect('S in the short pause after a sign replays that sign', await js(`$('slow-note').textContent`) === 'Half speed, 0:34.0–0:35.6', await js(`$('slow-note').textContent`));
  await key('m');
  expect('ticking the box back on with the mouse brings M, S and their names back at once', focused === 'keys' && await js(`document.activeElement.id === 'keys' && document.querySelectorAll('#notes li').length === 3 && $('confused').getAttribute('aria-keyshortcuts') + $('slow').getAttribute('aria-keyshortcuts') === 'MS'`), await js(`[document.activeElement.id, document.querySelectorAll('#notes li').length]`));
  await until(`!$('player').classList.contains('marked')`, 1500);
  await js(`$('player').pause()`);
  await clickSeek(`document.querySelector('#timeline li[data-start="11.6"]')`);
  await send('Emulation.setDeviceMetricsOverride', { width: 375, height: 760, deviceScaleFactor: 1, mobile: true });
  expect('the two buttons with their keys fit on a phone', await js(`document.documentElement.scrollWidth <= innerWidth`), await js(`[document.documentElement.scrollWidth, innerWidth]`));
  await send('Emulation.clearDeviceMetricsOverride');
  await shot('keys.png');

  const blocked = await send('Page.addScriptToEvaluateOnNewDocument', {
    source: `IDBFactory.prototype.open = () => { throw new DOMException('blocked', 'SecurityError'); };`,
  });
  await reload();
  await mark();
  await click('record-question');
  await recording();
  await sleep(600);
  await click('finish');
  expect('blocked IndexedDB warns about the temporary clip', await until(`$('questions').children.length === 1 && /could not be saved/.test($('storage').textContent)`), 'temporary');
  await click('delete-all');
  expect('even without storage, delete clears the tab and warns about disk', await until(`!$('notes').children.length && !$('questions').children.length && /clear site data/i.test($('storage').textContent)`, 2000), await js(`$('storage').textContent`));
  await send('Page.removeScriptToEvaluateOnNewDocument', { identifier: blocked.identifier });
  if (!hosted) expect('no HTTP requests during lessons, recording, persistence or playback', outbound.length === 0, outbound.length);
  else {
    const off = outbound.filter((r) => new URL(r.split(' ')[1]).origin !== hosted.origin);
    const odd = outbound.filter((r) => !r.startsWith('GET ') || (/\/api\//.test(r) && !r.endsWith('/api/status')));
    const loads = outbound.filter((r) => r === `GET ${hosted.href}`).length;
    const probes = outbound.filter((r) => r.endsWith('/api/status')).length;
    expect('static host: every request is a GET to the same origin, and the only helper call is one status probe per page load', off.length === 0 && odd.length === 0 && loads > 0 && probes === loads, { total: outbound.length, loads, probes, off, odd });
  }
} catch (e) {
  fails.push(String(e.stack || e));
  log(String(e.stack || e));
} finally {
  log(fails.length ? `UI CHECK FAIL (${fails.length})` : 'UI CHECK PASS');
  fs.writeFileSync(path.join(outDir, 'ui-check.txt'), lines.join('\n') + '\n');
  clearTimeout(timeout);
  const closed = new Promise((resolve) => chrome.once('exit', resolve));
  await send('Browser.close').catch(() => {});
  ws.close();
  await Promise.race([closed, sleep(3000)]);
  if (chrome.exitCode === null) chrome.kill();
  await fs.promises.rm(profile, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 });
  process.exit(fails.length ? 1 : 0);
}
