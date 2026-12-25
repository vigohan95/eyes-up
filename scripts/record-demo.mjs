// Silent demo film, shot in headless Chrome on the bundled water-cycle lesson (real IRIS index).
// Nothing is added to the page while filming: title cards, the caption strip and the file cards are drawn by ffmpeg
// afterwards, so every pixel above the strip is the app as a student gets it.
// The camera is Chrome's fake device. With FAKE_CAMERA=<file.y4m> it plays that clip (a labelled Sign-Speak avatar
// asking the question); without it, Chrome's test pattern.
// "Your own lesson" needs the API. With REAL=1, SIGNSPEAK_API_KEY and OWN_LESSON=<video> it is one real, billed take.
// Without them it runs on the stand-in API with a test clip and the film says so on screen: a rehearsal, never a submission.
//   [FAKE_CAMERA=question.y4m] [REAL=1 OWN_LESSON=lesson.mp4] node record-demo.mjs <frames-dir> <out.mp4> <log.txt>
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const app = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'app');
const require = createRequire(import.meta.url);
const Fake = require(path.join(app, 'fake-signspeak.js'));
const P = require(path.join(app, 'proxy.js'));
const [framesDir, outFile, logFile] = process.argv.slice(2).map((p) => path.resolve(p));
fs.rmSync(framesDir, { recursive: true, force: true });
fs.mkdirSync(framesDir, { recursive: true });

const REAL = process.env.REAL === '1';
if (REAL && !(process.env.SIGNSPEAK_API_KEY && process.env.OWN_LESSON)) throw new Error('REAL=1 needs SIGNSPEAK_API_KEY and OWN_LESSON');
const ownLesson = path.resolve(process.env.OWN_LESSON || path.join(app, 'demo', 'unindexed.webm'));
const KEY = REAL ? process.env.SIGNSPEAK_API_KEY.trim() : 's8k_sk_stand_in_only';
// The stand-in answers after about half a minute, like the real API did, so the wait and its speed-up are rehearsed too.
const script = { jobDoneAfter: 14 };
const fake = REAL ? null : await Fake.start({ key: KEY, script });
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'iris5-rec-'));
const helperLog = path.join(work, 'helper-requests.log');
const server = P.createServer({ base: fake ? fake.base : 'https://api.sign-speak.com/v1', key: KEY, root: app, stateFile: path.join(work, 's.json'), onRequest: P.fileLog(helperLog) });
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const origin = `http://127.0.0.1:${server.address().port}`;

// Page plus caption strip make a 16:9 frame.
const W = 1920;
const BAR = 90;
const H = 1080 - BAR;
const CHROME = process.env.CHROME || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'iris5-rec-chrome-'));
const chrome = spawn(CHROME, [
  '--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`,
  '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream',
  ...(process.env.FAKE_CAMERA ? [`--use-file-for-fake-video-capture=${path.resolve(process.env.FAKE_CAMERA)}`] : []),
  '--disable-background-networking', '--disable-sync', '--no-default-browser-check', '--no-first-run',
  '--autoplay-policy=no-user-gesture-required', '--lang=en-US', `--window-size=${W},${H}`, 'about:blank',
], { stdio: 'ignore' });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Lesson time the mark and the question are put on.
const MOMENT = 16.2;
const lines = [];
const t0 = Date.now();
const frames = [];
// Stretches shown faster than they happened (waiting on the API), on the recording's clock.
const fast = [];
// Film time: the recording's clock from its first frame, with the fast stretches squeezed.
const film = (t) => { let o = t - frames[0].at; for (const r of fast) o -= Math.max(0, Math.min(t, r.to) - r.from) * (1 - 1 / r.factor); return o; };
// Second column is the time in the finished cut.
const log = (s) => { const l = `${((Date.now() - t0) / 1000).toFixed(1).padStart(6)}s ${frames.length ? film(Date.now() / 1000).toFixed(1).padStart(5) : '    -'} ${s}`; lines.push(l); console.log(l); };

async function connect() {
  for (let i = 0; i < 50; i++) {
    try {
      const port = parseInt(fs.readFileSync(path.join(profile, 'DevToolsActivePort'), 'utf8'), 10);
      const page = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find((t) => t.type === 'page');
      if (page) return page;
    } catch {}
    await sleep(200);
  }
  throw new Error('chrome did not start');
}

const captions = [];
const covers = [];
const asked = [];
// Lines drawn over the picture itself; only a rehearsal has one.
const notices = [];
// Frames and stills are both stamped on arrival, one clock; the last frame is held until the recording stops.
let stoppedAt = null;
let ws;
let failed = null;
try {
  ws = new WebSocket((await connect()).webSocketDebuggerUrl);
  await new Promise((r) => { ws.onopen = r; });
  let seq = 0;
  const wait = new Map();
  const send = (method, params = {}) => new Promise((ok, bad) => { const i = ++seq; wait.set(i, [ok, bad]); ws.send(JSON.stringify({ id: i, method, params })); });
  // A dead Chrome must fail the run, not leave every pending call waiting forever.
  ws.onclose = () => { for (const [, bad] of wait.values()) bad(new Error('chrome connection closed')); wait.clear(); };
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.method === 'Network.requestWillBeSent') asked.push(`${m.params.request.method} ${m.params.request.url}`);
    if (m.method === 'Page.screencastFrame') {
      const file = path.join(framesDir, `f${String(frames.length).padStart(5, '0')}.jpg`);
      fs.writeFileSync(file, Buffer.from(m.params.data, 'base64'));
      frames.push({ file, at: Date.now() / 1000 });
      send('Page.screencastFrameAck', { sessionId: m.params.sessionId });
    }
    if (m.id && wait.has(m.id)) { const [ok, bad] = wait.get(m.id); wait.delete(m.id); m.error ? bad(new Error(m.error.message)) : ok(m.result); }
  };
  const js = async (expr) => {
    const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true, userGesture: true });
    if (r.exceptionDetails) throw new Error(`${expr}\n${JSON.stringify(r.exceptionDetails)}`);
    return r.result.value;
  };
  const until = async (expr, ms = 10000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await js(expr)) return true; await sleep(100); } throw new Error(`timed out: ${expr}`); };
  // What ffmpeg draws later, on the recording's clock.
  const at = () => Date.now() / 1000;
  // Headless screencast can skip a frame for a change on an otherwise still page, so each caption also gets a screenshot.
  const still = async () => {
    await sleep(150);
    const r = await send('Page.captureScreenshot', { format: 'jpeg', quality: 85 });
    const file = path.join(framesDir, `s${String(frames.length).padStart(5, '0')}.jpg`);
    fs.writeFileSync(file, Buffer.from(r.data, 'base64'));
    frames.push({ file, at: Date.now() / 1000 });
  };
  // A caption stays up long enough to read before the next one, or a title card, may replace it.
  let readBy = 0;
  const read = async () => { const ms = readBy - Date.now(); if (ms > 0) await sleep(ms); };
  const say = async (text) => {
    await read();
    log(`caption: ${text}`);
    if (captions.length) captions.at(-1).to ??= at();
    captions.push({ from: at(), text });
    readBy = Date.now() + 900 + text.split(/\s+/).length * 270;
    return still();
  };
  // A full-frame card: black with a title and smaller lines under it, or a file's own text under its name.
  const card = async (text, file, extra = {}) => {
    if (file === undefined) await read();
    log(`card: ${text}`);
    if (file === undefined && captions.length) captions.at(-1).to ??= at();
    covers.push({ from: at(), text, file, ...extra });
  };
  const uncover = () => { covers.at(-1).to = at(); };
  // Scripted clicks show no pointer, so the control gets its focus ring for a moment first.
  const press = async (el) => { const ring = await js(`(${el}.focus({ preventScroll: true }), ${el}.matches(':focus-visible'))`); await still(); log(`focus on ${await js(`(${el}.textContent.trim() || ${el}.parentElement.textContent.trim()).slice(0, 30)`)}, ring ${ring}`); await sleep(600); await js(`${el}.click()`); };
  const seek = (to) => js(`new Promise((r) => { const v = document.getElementById('player'); v.addEventListener('seeked', () => r(true), { once: true }); v.currentTime = ${to}; })`);
  const key = async (k, code, vk) => { for (const type of ['rawKeyDown', 'keyUp']) await send('Input.dispatchKeyEvent', { type, key: k, code, windowsVirtualKeyCode: vk }); };
  const t = () => js(`document.getElementById('player').currentTime`);
  const pickFile = async (selector, file) => {
    const { root } = await send('DOM.getDocument');
    const { nodeId } = await send('DOM.querySelector', { nodeId: root.nodeId, selector });
    await send('DOM.setFileInputFiles', { nodeId, files: [file] });
  };
  // Picks the lesson with the real index, whatever the page opened on.
  const chooseWater = async () => {
    await js(`(() => { const s = document.getElementById('lesson'); s.value = [...s.options].find((o) => o.text.startsWith('The water cycle')).value; s.dispatchEvent(new Event('change')); })()`);
    await until(`document.getElementById('player').readyState >= 2 && document.querySelectorAll('#timeline li').length > 0`, 15000);
  };
  // The helper's log as it is on disk, with the date dropped and runs of the same request folded.
  const logCount = () => { try { return fs.readFileSync(helperLog, 'utf8').trim().split('\n').length; } catch { return 0; } };
  const logLines = (from = 0) => {
    const rows = [];
    for (const l of fs.readFileSync(helperLog, 'utf8').trim().split('\n').slice(from)) {
      const line = l.replace(/^\S+T(\d\d:\d\d:\d\d)\.\d+Z /, '$1  ');
      const last = rows.at(-1);
      if (last && last.text.slice(10) === line.slice(10)) last.n++;
      else rows.push({ text: line, n: 1 });
    }
    return rows.map((o) => (o.n > 1 ? `${o.text}   (x${o.n})` : o.text)).join('\n');
  };

  await send('Page.enable');
  await send('DOM.enable');
  // Every request the browser makes during the film, so "the page only talks to the helper" is counted, not claimed.
  await send('Network.enable');
  await send('Emulation.setDeviceMetricsOverride', { width: W, height: H, deviceScaleFactor: 1, mobile: false });
  await send('Page.navigate', { url: `${origin}/` });
  await until(`document.readyState === 'complete' && !!document.getElementById('lesson').value`);
  // Choose the lesson and wait for its first picture before filming.
  await chooseWater();
  // Chrome draws focus rings only once it has seen a key.
  await key('Shift', 'ShiftLeft', 16);
  const downloads = path.join(profile, 'downloads');
  await send('Page.setDownloadBehavior', { behavior: 'allow', downloadPath: downloads });
  // The film joins the lesson a few seconds before the stretch with no captions, so nothing is skipped on screen.
  await seek(10.6);
  await send('Page.startScreencast', { format: 'jpeg', quality: 85, maxWidth: W, maxHeight: H, everyNthFrame: 1 });
  await still();
  await card('In an ASL class, your eyes are the only way in.', undefined, { sub: 'Silent film. Everything is in the captions.' });
  await sleep(3000);
  uncover();
  await card('Look down to write a note, and you miss what the teacher signs.');
  await sleep(3000);
  uncover();
  await say('A science lesson in ASL, signed by a generated Sign-Speak avatar. Sign-Speak IRIS turned it into the timed index on the right.');
  await read();

  await say('The student watches. No looking down to write notes.');
  await js(`document.getElementById('player').play()`);
  await until(`document.getElementById('player').currentTime > 16.1`, 15000);
  await js(`document.getElementById('player').pause()`);
  // 16.2 is where her hand starts up for the sentence IRIS left out; a poll would stop anywhere in a tenth of a second around it.
  await seek(MOMENT);
  log(`player paused at ${(await t()).toFixed(1)}`);
  await say('Captions are an index, not the teacher. These 5.6 seconds have no captions, so the app marks the gap instead of guessing.');
  await read();

  await say('One click on the gap replays from just before it.');
  await sleep(1200);
  await press(`document.querySelector('#timeline li.gap')`);
  await until(`(() => { const t = document.getElementById('player').currentTime; return t > 10 && t < 15; })()`, 5000);
  log(`gap click landed at ${(await t()).toFixed(1)}`);
  await js(`document.getElementById('player').play()`);
  // What the generated teacher was given to sign here is in sample/water-cycle.json; the index has no row for it.
  await say('The lesson script for this stretch: "High in the sky, the air is cold." IRIS returned no caption for it. Only the video has it.');
  await until(`document.getElementById('player').currentTime > 20.4`, 12000);
  await js(`document.getElementById('player').pause()`);
  log(`replayed through the gap to ${(await t()).toFixed(1)}`);
  await read();

  // Played out in full at real half speed: the point is seeing the signs slowly, and that it stops by itself.
  await say('Press S: only that stretch plays again, at half speed, and stops by itself.');
  await key('s', 'KeyS', 83);
  await until(`document.getElementById('player').playbackRate === 0.5 && !document.getElementById('player').paused`, 3000);
  await still();
  log(`S: "${await js(`document.getElementById('slow-note').textContent`)}" from ${(await t()).toFixed(1)}`);
  await until(`document.getElementById('player').paused && document.getElementById('player').playbackRate === 1`, 20000);
  await still();
  log(`slow replay stopped by itself at ${(await t()).toFixed(1)}`);
  await read();

  // The mark and the question both go on the moment her hand starts up, so jumping back to them shows the sentence.
  await seek(MOMENT);
  await say('Still unclear? Press M, eyes still on the teacher. The ring says it was marked.');
  await sleep(1200);
  await key('m', 'KeyM', 77);
  await until(`document.querySelectorAll('#notes li').length > 0`, 3000);
  await still();
  log(`M ring shown ${await js(`document.getElementById('player').classList.contains('marked')`)}`);
  log(`note: ${await js(`document.querySelector('#notes li').textContent`)}`);
  await read();

  // The cut must say who is signing: never let a generated avatar pass for a real student.
  await say(process.env.FAKE_CAMERA
    ? 'Or sign a question to the teacher, tied to this moment. (The student here is a generated Sign-Speak avatar.)'
    : 'Or sign a question to the teacher, tied to this moment. (Camera here is a test pattern.)');
  await until(`!document.getElementById('record-question').disabled`, 5000);
  await press(`document.getElementById('record-question')`);
  await until(`document.getElementById('camera').srcObject && document.getElementById('camera').readyState >= 2 && !document.getElementById('finish').disabled`, 8000);
  await sleep(4000);
  await press(`document.getElementById('finish')`);
  await until(`document.querySelectorAll('#questions li').length > 0`, 8000);
  await still();
  log(`question: ${await js(`document.querySelector('#questions li').textContent`)}`);
  log(`left column ends at ${await js(`Math.round(document.getElementById('delete-all').getBoundingClientRect().bottom)`)} of ${H}`);
  await read();

  // The lesson has moved on by the time the student comes back to the question, so the jump back is visible.
  await seek(38.5);
  await say('Later, further into the lesson: play the question back, then jump to the moment it was about.');
  await js(`document.getElementById('player').play()`);
  await sleep(1800);
  await js(`document.getElementById('player').pause()`);
  log(`lesson moved on to ${(await t()).toFixed(1)}, status line "${await js(`document.getElementById('record-status').textContent`)}"`);
  await press(`document.querySelector('#questions li .replay')`);
  await until(`!document.getElementById('question-player').hidden && document.getElementById('question-player').currentTime > 0.5`, 8000);
  await still();
  await sleep(3000);
  await press(`document.querySelector('#questions li .original')`);
  await until(`!document.getElementById('player').hidden && !document.getElementById('player').paused`, 5000);
  log(`lesson resumed at ${(await t()).toFixed(1)}`);
  await sleep(1700);
  await js(`document.getElementById('player').pause()`);
  log(`and played on to ${(await t()).toFixed(1)}`);

  // Same as the .vtt below: the card is the downloaded file itself, measured on disk.
  await say('Save the signed question as a video file and send it to the teacher yourself. Nothing is uploaded.');
  await press(`document.querySelector('#questions li .keep')`);
  const clip = (await js(`document.getElementById('record-status').textContent`)).match(/as (\S+)\. /)?.[1];
  if (!clip) throw new Error('Save clip did not say what it saved');
  let clipBytes = 0;
  for (let i = 0; i < 40 && !clipBytes; i++) { await sleep(100); try { clipBytes = fs.statSync(path.join(downloads, clip)).size; } catch {} }
  if (!clipBytes) throw new Error(`download did not arrive: ${clip}`);
  const clipSeconds = Number(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', path.join(downloads, clip)]).toString().trim());
  await still();
  log(`saved ${clip}: ${clipBytes} bytes, ffprobe ${Number.isFinite(clipSeconds) ? clipSeconds.toFixed(1) + ' s' : 'no duration'}`);
  await sleep(1500);
  await card(`Downloaded file: ${clip}`, [`${Math.round(clipBytes / 1024)} KB video`, Number.isFinite(clipSeconds) ? `${clipSeconds.toFixed(1)} seconds of the signed question` : 'the signed question'].join('\n'), { foot: 'Read back from disk after the browser download.' });
  await read();
  await sleep(1200);
  uncover();

  await say('Before the test: find every place the teacher signed "precipitation".');
  await js(`document.getElementById('q').focus({ preventScroll: true })`);
  await send('Input.insertText', { text: 'precipitation' });
  await until(`document.querySelectorAll('#hits li').length >= 2`, 3000);
  await still();
  log(`hits: ${await js(`document.querySelectorAll('#hits li').length`)}`);
  await sleep(1800);
  await press(`document.querySelectorAll('#hits li')[1]`);
  await sleep(500);
  log(`hit click landed at ${(await t()).toFixed(1)}`);
  await js(`document.getElementById('player').play()`);
  // Stop inside the sentence that was searched for, before the next row takes the highlight.
  await sleep(3200);
  await js(`document.getElementById('player').pause()`);
  await still();
  log(`index row in view: ${await js(`(() => { const li = document.querySelector('#timeline li.now'); if (!li) return 'none'; const r = li.getBoundingClientRect(); return li.textContent.slice(0, 40) + ' | top ' + Math.round(r.top) + ' bottom ' + Math.round(r.bottom); })()`)}`);

  // The student's own lesson: the only part that calls Sign-Speak.
  if (!REAL) notices.push({ from: at(), text: 'REHEARSAL: stand-in API and a test clip. The real Sign-Speak take replaces this part.' });
  await say('Your own lesson: open the video file. It has no index yet.');
  await press(`document.querySelector('#add summary')`);
  await sleep(700);
  await pickFile('#pick', ownLesson);
  await until(`document.getElementById('lesson').selectedOptions[0]?.text === ${JSON.stringify(path.basename(ownLesson))} && document.getElementById('player').readyState >= 2`, 15000);
  const ownId = await js(`document.getElementById('lesson').value`);
  if (!REAL) script.duration = Math.round(await js(`document.getElementById('player').duration`) * 1000) / 1000;
  await still();
  log(`opened ${path.basename(ownLesson)}: status "${await js(`document.getElementById('status').textContent`)}", index rows ${await js(`document.querySelectorAll('#timeline li').length`)}`);
  await read();

  // An index names its video by a hash of the file, so another lesson's index is turned away.
  const wrong = path.join(work, 'water-cycle.index.json');
  fs.writeFileSync(wrong, JSON.stringify(await js(`window.DEMO_RECEIPTS.water`)));
  await say("Attach another lesson's index by mistake, and it is refused. Each index is tied to its own video file.");
  await pickFile('#receipt', wrong);
  await until(`document.getElementById('status').classList.contains('warn')`, 5000);
  await still();
  log(`wrong index: "${await js(`document.getElementById('status').textContent`)}"`);
  await read();

  await say(REAL
    ? 'For a real class, the signer must agree before the video is sent. (This teacher is a generated Sign-Speak avatar.) Then press once.'
    : 'For a real class, the signer must agree before the video is sent. (Here: a test clip.) Then press once.');
  await press(`document.getElementById('index-ok')`);
  await still();
  await read();
  const before = logCount();
  await press(`document.getElementById('make-index-go')`);
  const pressed = at();
  await until(`document.getElementById('status').textContent.startsWith('Making')`, 3000);
  await still();
  // Its words need the length of the wait, which is only known afterwards; ffmpeg draws them later anyway.
  const waiting = { from: at(), text: '' };
  captions.at(-1).to ??= waiting.from;
  captions.push(waiting);
  // The page is still between ticks of its counter; a screenshot per tick keeps the wait on film.
  for (;;) {
    if (await js(`document.querySelectorAll('#timeline li').length > 0 || document.getElementById('status').classList.contains('warn')`)) break;
    if (at() - pressed > 600) throw new Error('index did not come back in 10 minutes');
    await still();
    await sleep(350);
  }
  const back = at();
  const waited = back - pressed;
  if (await js(`document.getElementById('status').classList.contains('warn')`)) throw new Error(`index failed: ${await js(`document.getElementById('status').textContent`)}`);
  // About six seconds on film whatever it took, and the caption says how much faster.
  const factor = Math.max(1, Math.round(waited / 6));
  // Only the stretch under the waiting caption is squeezed, never the tail of the caption before it.
  if (factor > 1) fast.push({ from: waiting.from, to: back, factor });
  waiting.text = `Waiting for Sign-Speak: ${Math.round(waited)} seconds${factor > 1 ? `, shown at ${factor}x speed` : ''}. The page counts the wait.`;
  log(`caption: ${waiting.text}`);
  log(`index back after ${waited.toFixed(1)} s: status "${await js(`document.getElementById('status').textContent`)}", rows ${await js(`document.querySelectorAll('#timeline li').length`)}, save link shown ${await js(`!document.getElementById('index-save').hidden`)}`);
  // The waiting caption gets its reading time on film even when the answer came at once.
  readBy = Date.now() + Math.max(0, 4200 - ((back - waiting.from) / factor) * 1000);
  await say('The index attaches itself. Save it, and reopening this lesson never sends the video again.');
  await sleep(1500);
  // A paid take must not die here if the index came back as one long gap.
  await press(`document.querySelector('#timeline li:not(.gap), #timeline li')`);
  await js(`document.getElementById('player').play()`);
  await sleep(2200);
  await js(`document.getElementById('player').pause()`);
  await read();

  const offsite = asked.filter((r) => !/^\w+ (data|blob):/.test(r) && !r.split(' ')[1].startsWith(`${origin}/`));
  const overHttp = asked.filter((r) => /^\w+ https?:/.test(r)).length;
  fs.writeFileSync(path.join(work, 'browser-requests.txt'), asked.join('\n') + '\n');
  log(`browser requests so far: ${asked.length} (${overHttp} over HTTP, the rest blob: and data: inside the page), to any other host: ${offsite.length}`);
  if (offsite.length) throw new Error(`the browser asked another host: ${offsite[0]}`);
  await say('The page only talks to a helper on this computer. The helper adds the API key, uploads, polls, and deletes the upload once the index is back.');
  const firstRun = logLines(before);
  log(`helper log, first press:\n${firstRun}`);
  await card('Helper log for this run (repeated requests folded)', firstRun, { log: true, foot: `helper-requests.log, read back from disk. Browser side, whole film so far: ${overHttp} HTTP requests, all to 127.0.0.1, none to any other host.` });
  await read();
  uncover();

  const again = logCount();
  await say('Pressed again: same video. No new upload, no new job. The helper fetches the one already made.');
  await press(`document.getElementById('make-index-go')`);
  await until(`/already had the index/.test(document.getElementById('status').textContent)`, 60000);
  await still();
  log(`second press: status "${await js(`document.getElementById('status').textContent`)}"`);
  await sleep(2600);
  const secondRun = logLines(again);
  log(`helper log, second press:\n${secondRun}`);
  if (/ (POST|DELETE) \/v1\//.test(secondRun)) throw new Error('second press sent a POST or DELETE upstream; the caption would be false');
  await card('Helper log, second press', secondRun, { log: true, foot: 'Only GET requests went to Sign-Speak: no POST /v1/files, no POST /v1/sign/translations.' });
  await sleep(5000);
  uncover();
  if (!REAL) notices.at(-1).to = at();
  log(`own lesson id ${ownId}`);

  // Back to the lesson the student was studying; its note and question are still on the page.
  // The set-up panel is folded away again and the search box emptied, as a student done with both would leave them.
  await press(`document.querySelector('#add summary')`);
  await js(`(() => { const q = document.getElementById('q'); q.value = ''; q.dispatchEvent(new Event('input')); })()`);
  await chooseWater();
  await seek(56.4);

  await say('Keyboard-friendly: Tab to a note, press Enter, and the lesson jumps back to it.');
  await js(`document.getElementById('confused').focus({ preventScroll: true })`);
  await still();
  await sleep(900);
  const tab = async () => { await key('Tab', 'Tab', 9); await still(); await sleep(900); };
  // However many controls now sit between the mark button and the note list.
  for (let i = 0; i < 6 && !(await js(`!!document.activeElement.closest('#notes')`)); i++) await tab();
  log(`tab reached: ${await js(`document.activeElement.textContent.trim().slice(0, 40)`)}`);
  await key('Enter', 'Enter', 13);
  await until(`document.getElementById('player').currentTime < 20`, 3000);
  log(`Enter on the note jumped to ${(await t()).toFixed(1)}`);
  await js(`document.getElementById('player').play()`);
  await sleep(1500);
  await js(`document.getElementById('player').pause()`);
  await still();

  // The export is a real download; what the card shows is that file read back from disk.
  // Say only what the picture shows: one link pressed, one file on disk. The caption stays up under the file card.
  await say('Your marks export as a standard .vtt file. This is the file that was just downloaded.');
  await press(`document.getElementById('vtt-marks')`);
  const name = await js(`document.getElementById('vtt-marks').download`);
  let vtt = null;
  for (let i = 0; i < 40 && vtt === null; i++) { await sleep(100); try { vtt = fs.readFileSync(path.join(downloads, name), 'utf8'); } catch {} }
  if (vtt === null) throw new Error(`download did not arrive: ${name}`);
  log(`downloaded ${name}: ${JSON.stringify(vtt)}`);
  await sleep(600);
  await card(`Downloaded file: ${name}`, vtt.trim(), { foot: 'Read back from disk after the browser download.' });
  await read();
  await sleep(1500);
  uncover();

  // Kept in this browser: shown by reloading the page on film, not by saying so.
  await say('Now the page is reloaded.');
  await sleep(1200);
  await send('Page.reload');
  await sleep(300);
  await until(`document.readyState === 'complete' && !!document.getElementById('lesson').value`);
  // The page as it opens, long enough to see that it did start over.
  await still();
  await sleep(900);
  await chooseWater();
  await until(`document.querySelectorAll('#notes li').length > 0 && document.querySelectorAll('#questions li').length > 0`, 8000);
  await key('Shift', 'ShiftLeft', 16);
  await seek(MOMENT);
  log(`after reload: note "${await js(`document.querySelector('#notes li').textContent`)}", question "${await js(`document.querySelector('#questions li').textContent`)}"`);
  await still();
  await say('Reloaded, lesson chosen again. The note and the signed question are still here: they are kept in this browser.');
  await read();
  await say('One button deletes all of them.');
  await press(`document.getElementById('delete-all')`);
  await until(`document.getElementById('storage').textContent.startsWith('Deleted')`, 5000);
  await still();
  log(`delete all: "${await js(`document.getElementById('storage').textContent`)}", notes ${await js(`document.querySelectorAll('#notes li').length`)}, questions ${await js(`document.querySelectorAll('#questions li').length`)}`);
  await read();
  await sleep(800);

  await card('Eyes Up', undefined, { end: [
    'Lesson notes for Deaf students in ASL classes: watch the teacher, mark what was not clear, ask in sign.',
    'Built on Sign-Speak IRIS 5 (the lesson index) and SLG 3 (the generated signers in this film).',
    'Runs on your own computer. Install steps and source are in the submission.',
    ...(REAL ? [] : ['REHEARSAL CUT: the "your own lesson" part ran on a stand-in API. Not for submission.']),
  ] });
  await sleep(5500);
  uncover();
  stoppedAt = Date.now() / 1000;
  await send('Page.stopScreencast');
} catch (e) {
  failed = e;
  log(`FAIL ${e.message}`);
} finally {
  ws?.close();
  chrome.kill();
  server.close();
  server.closeAllConnections();
  await fake?.close();
}

if (frames.length > 1) {
  frames.sort((a, b) => a.at - b.at);
  // Screencast frames arrive only on change. Each output frame, 30 a second, is the newest picture at that instant;
  // per-image durations in a concat list came out about 7% long.
  const start = frames[0].at;
  const end = Math.max(stoppedAt ?? 0, frames.at(-1).at + 1);
  const picks = [];
  for (let n = 0, i = 0, real = start; ; n++) {
    while (real < end && film(real) < n / 30) real += 1 / 240;
    if (real >= end) break;
    while (i + 1 < frames.length && frames[i + 1].at <= real) i++;
    picks.push(`file '${path.basename(frames[i].file)}'`);
  }
  fs.writeFileSync(path.join(framesDir, 'list.txt'), picks.join('\n') + '\n');

  const stamp = (at) => { const c = Math.max(0, Math.round(film(at) * 100)); return `${Math.floor(c / 360000)}:${String(Math.floor(c / 6000) % 60).padStart(2, '0')}:${String(Math.floor(c / 100) % 60).padStart(2, '0')}.${String(c % 100).padStart(2, '0')}`; };
  const esc = (text) => text.replace(/[{}]/g, '').replace(/\r?\n/g, '\\N');
  const FULL = H + BAR;
  const events = [];
  for (const c of captions) {
    // No caption under a title card; a file card leaves the strip alone.
    let to = c.to ?? end;
    for (const k of covers) if (k.file === undefined && k.from < to && (k.to ?? end) > c.from) to = Math.min(to, k.from);
    if (to > c.from) events.push(`Dialogue: 0,${stamp(c.from)},${stamp(to)},Caption,,0,0,0,,{\\an5\\pos(${W / 2},${H + BAR / 2})}${esc(c.text)}`);
  }
  for (const k of covers) {
    const span = `${stamp(k.from)},${stamp(k.to ?? end)}`;
    if (k.end) events.push(`Dialogue: 1,${span},Card,,0,0,0,,{\\an5\\pos(${W / 2},${FULL / 2})}{\\fs120}${esc(k.text)}{\\fs38\\b0}\\N\\N${k.end.map(esc).join('\\N\\N')}`);
    else if (k.file === undefined) events.push(`Dialogue: 1,${span},Card,,0,0,0,,{\\an5\\pos(${W / 2},${FULL / 2})}${esc(k.text)}${k.sub ? `\\N\\N{\\fs36\\b0}${esc(k.sub)}` : ''}`);
    else {
      events.push(`Dialogue: 1,${span},FileName,,0,0,0,,{\\an7\\pos(160,130)}${esc(k.text)}`, `Dialogue: 1,${span},${k.log ? 'Log' : 'File'},,0,0,0,,{\\an7\\pos(160,230)}${esc(k.file)}`);
      if (k.foot) events.push(`Dialogue: 1,${span},Foot,,0,0,0,,{\\an1\\pos(160,${H - 40})}${esc(k.foot)}`);
    }
  }
  for (const n of notices) events.push(`Dialogue: 2,${stamp(n.from)},${stamp(n.to ?? end)},Notice,,0,0,0,,{\\an8\\pos(${W / 2},8)}${esc(n.text)}`);
  fs.writeFileSync(path.join(framesDir, 'overlay.ass'), `[Script Info]
ScriptType: v4.00+
PlayResX: ${W}
PlayResY: ${FULL}
WrapStyle: 0
ScaledBorderAndShadow: yes

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Caption,Segoe UI,33,&H00FFFFFF,&H00FFFFFF,&H00000000,&H00000000,-1,0,0,0,100,100,0,0,1,0,0,5,60,60,0,1
Style: Card,Segoe UI,68,&H00FFFFFF,&H00FFFFFF,&H00000000,&H00000000,-1,0,0,0,100,100,0,0,1,0,0,5,220,220,0,1
Style: FileName,Segoe UI,44,&H00FFFFFF,&H00FFFFFF,&H00000000,&H00000000,-1,0,0,0,100,100,0,0,1,0,0,7,160,160,0,1
Style: File,Consolas,34,&H00F0E8E2,&H00F0E8E2,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,0,0,7,160,160,0,1
Style: Log,Consolas,27,&H00F0E8E2,&H00F0E8E2,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,0,0,7,160,60,0,1
Style: Foot,Segoe UI,28,&H00C8BEB4,&H00C8BEB4,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,0,0,1,160,160,0,1
Style: Notice,Segoe UI,26,&H00FFFFFF,&H00FFFFFF,&H001E26B3,&H001E26B3,-1,0,0,0,100,100,0,0,3,6,0,8,40,40,0,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
${events.join('\n')}
`);
  const boxes = covers.map((k) => `drawbox=x=0:y=0:w=iw:h=${k.file === undefined ? 'ih' : H}:color=${k.file === undefined ? 'black' : '0x0f172a'}:t=fill:enable='between(t,${film(k.from).toFixed(2)},${film(k.to ?? end).toFixed(2)})'`);
  // Relative names and cwd keep Windows drive colons out of the filter string.
  execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'concat', '-safe', '0', '-i', 'list.txt',
    '-vf', ['setpts=N/(30*TB)', `scale=${W}:${H}`, `pad=${W}:${FULL}:0:0:black`, ...boxes, 'ass=overlay.ass', 'format=yuv420p'].join(','),
    '-r', '30', '-c:v', 'libx264', '-crf', '23', '-preset', 'medium', '-movflags', '+faststart', outFile], { cwd: framesDir });
  log(`frames ${frames.length}, recorded ${(end - start).toFixed(1)}s, film ${film(end).toFixed(1)}s -> ${path.basename(outFile)} ${W}x${FULL}`);
}
fs.writeFileSync(logFile, lines.join('\n') + '\n');
// The raw files the cards were drawn from go next to the log.
for (const name of ['helper-requests.log', 'browser-requests.txt']) { try { fs.copyFileSync(path.join(work, name), path.join(path.dirname(logFile), name)); } catch {} }
process.exit(failed ? 1 : 0);
