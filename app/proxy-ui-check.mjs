// Serves the app through proxy.js against the stand-in API, then drives "Make an index" in headless Chrome.
// No Sign-Speak call and no real key: the stand-in only accepts a throwaway test key.
//   node proxy-ui-check.mjs <evidence-dir>
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const here = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const Fake = require('./fake-signspeak.js');
const P = require('./proxy.js');
const outDir = path.resolve(process.argv[2] || path.join(here, '..', 'evidence', 'proxy-ui'));
fs.mkdirSync(outDir, { recursive: true });

const CHROME = process.env.CHROME || { darwin: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', linux: '/usr/bin/google-chrome' }[process.platform] || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
// spawn() on a missing binary dies with a bare ENOENT stack; say what to do instead.
if (!fs.existsSync(CHROME)) { console.error(`Chrome was not found at ${CHROME}. Set CHROME to the path of Chrome or Chromium and run this again.`); process.exit(1); }
const KEY = 's8k_sk_stand_in_only';
const script = { jobDoneAfter: 3 };
const fake = await Fake.start({ key: KEY, script });
const stateFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'iris5-pui-')), 'pending.json');
const server = P.createServer({ base: fake.base, key: KEY, root: here, stateFile, pollMs: 50, timeoutMs: 20000, deleteWaitMs: 10 });
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const origin = `http://127.0.0.1:${server.address().port}`;

const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'iris5-pui-chrome-'));
const chrome = spawn(CHROME, [
  '--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`,
  '--disable-background-networking', '--disable-sync', '--no-default-browser-check', '--no-first-run',
  '--autoplay-policy=no-user-gesture-required', '--window-size=1280,1000', 'about:blank',
], { stdio: 'ignore' });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fails = [];
const lines = [];
const log = (s) => { lines.push(s); console.log(s); };
const expect = (name, ok, got) => { log(`${ok ? 'ok  ' : 'FAIL'} ${name}: ${JSON.stringify(got)}`); if (!ok) fails.push(name); };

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

const killer = setTimeout(() => chrome.kill(), 60000);
const requests = [];
let ws;
try {
  const page = await connect();
  ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((r) => { ws.onopen = r; });
  let seq = 0;
  const wait = new Map();
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.method === 'Network.requestWillBeSent') requests.push(`${m.params.request.method} ${m.params.request.url.replace(origin, '')}`);
    if (m.id && wait.has(m.id)) { const [ok, bad] = wait.get(m.id); wait.delete(m.id); m.error ? bad(new Error(m.error.message)) : ok(m.result); }
  };
  const send = (method, params = {}) => new Promise((ok, bad) => { const i = ++seq; wait.set(i, [ok, bad]); ws.send(JSON.stringify({ id: i, method, params })); });
  const js = async (expr) => {
    const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(`${expr}\n${JSON.stringify(r.exceptionDetails)}`);
    return r.result.value;
  };
  const until = async (expr, ms = 10000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await js(expr)) return true; await sleep(100); } return false; };
  const shot = async (name) => { const r = await send('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(path.join(outDir, name), Buffer.from(r.data, 'base64')); log(`shot ${name}`); };
  const status = () => js(`document.getElementById('status').textContent`);

  await send('Page.enable');
  await send('DOM.enable');
  await send('Network.enable');
  await send('Page.navigate', { url: `${origin}/` });
  await until(`document.readyState === 'complete' && !!document.getElementById('lesson').value`);

  await until(`!document.getElementById('make-index').hidden`);
  expect('helper controls show when served by the helper', await js(`!document.getElementById('make-index').hidden && !document.getElementById('index-note').hidden`), true);
  expect('with a key the privacy line says a video is uploaded only by pressing Make an index', await js(`document.getElementById('upload-note').textContent`).then((t) => /unless you press Make an index/.test(t)), true);
  expect('button stays off for a bundled demo', await js(`(document.getElementById('index-ok').click(), document.getElementById('make-index-go').disabled)`), true);
  expect('page source has no key', !await js(`document.documentElement.outerHTML.includes(${JSON.stringify(KEY)})`), 'not found');

  const { root } = await send('DOM.getDocument');
  const { nodeId } = await send('DOM.querySelector', { nodeId: root.nodeId, selector: '#pick' });
  await send('DOM.setFileInputFiles', { nodeId, files: [path.join(here, 'demo', 'unindexed.webm')] });
  await until(`document.getElementById('lesson').value.startsWith('file:') && Number.isFinite(document.getElementById('player').duration)`, 30000);
  const lesson = await js(`document.getElementById('lesson').value`);
  const length = await js(`document.getElementById('player').duration`);
  script.duration = Math.round(length * 1000) / 1000;
  expect('opened file has no index yet', await js(`document.querySelectorAll('#timeline li').length`) === 0, await status());
  expect('consent from the demo does not carry over to the opened file', await js(`!document.getElementById('index-ok').checked && document.getElementById('make-index-go').disabled`), true);
  expect('button turns on once the consent box is ticked for this file', !await js(`(document.getElementById('index-ok').click(), document.getElementById('make-index-go').disabled)`), 'enabled');

  await js(`document.getElementById('make-index-go').click()`);
  expect('button locks while the index is made', await js(`document.getElementById('make-index-go').disabled`), true);
  await until(`document.getElementById('status').textContent.startsWith('Making')`, 2000);
  expect('status counts the wait', /Waited \d+ s/.test(await status()), await status());
  const attached = await until(`document.querySelectorAll('#timeline li').length > 0`, 15000);
  expect('index attaches by itself', attached, await status());
  expect('status names the model, with no length-only warning, and points at the save link', (await status()) === 'Index: iris.5.glance. Save it, and reopening this lesson never sends the video again.', await status());
  expect('save link offered', await js(`!document.getElementById('index-save').hidden && document.getElementById('index-save').download.endsWith('.index.json')`), true);
  // A student who folded the panel away while waiting must still be offered the index they paid for.
  expect('save link shows with the add-a-lesson panel closed', await js(`(() => { document.getElementById('add').open = false; const r = document.getElementById('index-save').getBoundingClientRect(); return r.width > 0 && r.bottom <= document.getElementById('player').getBoundingClientRect().top + 1; })()`), true);
  const saved = await js(`fetch(document.getElementById('index-save').href).then((r) => r.json())`);
  expect('saved index carries this lesson id', saved.metadata?.lesson_id === lesson, saved.metadata);
  expect('search finds a caption from the new index', await js(`(() => { const q = document.getElementById('q'); q.value = 'snow'; q.dispatchEvent(new Event('input')); return document.querySelectorAll('#hits li').length; })()`) > 0, 'snow');
  await shot('indexed.png');

  const choose = (id) => js(`(() => { const s = document.getElementById('lesson'); s.value = ${JSON.stringify(id)}; s.dispatchEvent(new Event('change')); })()`);
  await choose('demo-weather');
  expect('save link and button state do not follow to another lesson', await js(`document.getElementById('index-save').hidden && document.getElementById('make-index-go').disabled`), true);
  await choose(lesson);
  expect('back on the lesson its own save link and its own consent are still there', await js(`!document.getElementById('index-save').hidden && document.getElementById('index-ok').checked`), true);
  const uploadsBefore = fake.calls.filter((c) => c.method === 'POST').length;
  await js(`document.getElementById('make-index-go').click()`);
  await until(`!document.getElementById('make-index-go').disabled`, 10000);
  const again = fake.calls.filter((c) => c.method === 'POST').length - uploadsBefore;
  expect('asking again for the same lesson uploads and bills nothing', again === 0, again);
  expect('and the page says so', /already had the index.*nothing was uploaded/.test(await status()), await status());

  // The bundled real lesson: avatar video plus the index IRIS actually returned.
  const waterId = await js(`[...document.getElementById('lesson').options].find((o) => o.text.startsWith('The water cycle'))?.value`);
  await choose(waterId);
  await until(`document.getElementById('player').readyState >= 1 && document.querySelectorAll('#timeline li').length > 0`, 15000);
  expect('water-cycle lesson loads with its real index', (await status()) === 'Index: iris.5.glance.', await status());
  const firstGap = await js(`(() => { const li = document.querySelector('#timeline li.gap'); return li && [li.dataset.start, li.textContent]; })()`);
  expect('the missed sentence shows as a no-caption row', firstGap && firstGap[0] === '14.9' && /5\.6 seconds/.test(firstGap[1]), firstGap);
  await js(`(document.getElementById('player').pause(), document.querySelector('#timeline li.gap').click())`);
  await until(`(() => { const t = document.getElementById('player').currentTime; return t > 10 && t < 15; })()`, 5000);
  const landed = await js(`[document.getElementById('player').currentTime, document.querySelector('#timeline li.gap').dataset.jump]`);
  expect('clicking it replays from just before the gap', landed[0] > 10 && landed[0] < 15, landed);
  const hits = await js(`(() => { const q = document.getElementById('q'); q.value = 'precipitation'; q.dispatchEvent(new Event('input')); return document.querySelectorAll('#hits li').length; })()`);
  expect('search finds the key term in the real captions', hits >= 2, hits);
  await shot('water-cycle.png');

  const create = fake.calls.find((c) => c.method === 'POST' && c.path === '/v1/sign/translations');
  expect('API got lesson_id in metadata', create?.json?.metadata?.lesson_id === lesson, create?.json?.metadata);
  expect('upload deleted at the API', fake.files.size === 0, fake.files.size);
  expect('upload was the whole file', fake.calls.find((c) => c.path === '/v1/files' && c.method === 'POST')?.bytes === fs.statSync(path.join(here, 'demo', 'unindexed.webm')).size, fake.calls.find((c) => c.path === '/v1/files' && c.method === 'POST')?.bytes);
  // data: and blob: are the player's own icons and the local file; anything with a scheme and host left the machine.
  const offsite = requests.filter((r) => /^\w+ \w+:\/\//.test(r));
  expect('page talked only to the helper', offsite.length === 0, offsite);
  expect('page made two index requests, the second one reused', requests.filter((r) => r.startsWith('POST /api/translate')).length === 2, requests.filter((r) => r.startsWith('POST')));
  expect('every API call carried the key in the header, none from the page', fake.calls.every((c) => c.auth === `Bearer ${KEY}`), fake.calls.length);

  // Judges start the helper with no key first; the panel has to say so instead of offering a button that can only fail.
  const bare = P.createServer({ pageOnly: true, root: here });
  await new Promise((r) => bare.listen(0, '127.0.0.1', r));
  try {
    await send('Page.navigate', { url: `http://127.0.0.1:${bare.address().port}/` });
    await until(`document.readyState === 'complete' && !!document.getElementById('lesson').value`);
    await until(`!document.getElementById('index-note').hidden`);
    expect('with no key the privacy line does not mention Make an index before the panel is opened', await js(`!document.getElementById('add').open && !/Make an index/.test(document.querySelector('.privacy').textContent)`), true);
    await js(`document.getElementById('add').open = true`);
    expect('with no key the panel says so and offers no button', await js(`document.getElementById('index-note').textContent`).then((t) => /without a Sign-Speak key/.test(t)), true);
    expect('with no key the button is hidden and the page never says to press it', await js(`document.getElementById('make-index').hidden && !/Make an index/.test(document.body.innerText)`), true);
  } finally {
    bare.closeAllConnections();
    await new Promise((r) => bare.close(r));
  }

  // A copy on a plain web host has no helper at all: /api/status is a 404 page, not JSON.
  let stuck = false;
  const plain = http.createServer((req, res) => {
    const file = path.join(here, path.basename(new URL(req.url, origin).pathname) || 'index.html');
    if (stuck && req.url.startsWith('/api/')) return;
    if (req.url.startsWith('/api/') || !fs.existsSync(file) || !fs.statSync(file).isFile()) return res.writeHead(404, { 'Content-Type': 'text/html' }).end('<h1>Not found</h1>');
    res.writeHead(200, { 'Content-Type': file.endsWith('.html') ? 'text/html' : 'text/javascript' }).end(fs.readFileSync(file));
  });
  await new Promise((r) => plain.listen(0, '127.0.0.1', r));
  try {
    await send('Page.navigate', { url: `http://127.0.0.1:${plain.address().port}/` });
    await until(`document.readyState === 'complete' && !!document.getElementById('lesson').value`);
    await until(`!document.getElementById('index-note').hidden`);
    expect('with no helper the first screen never shows the button or says to press it', await js(`!document.getElementById('add').open && document.getElementById('make-index').hidden && !/Make an index/.test(document.querySelector('.privacy').textContent)`), true);
    await js(`document.getElementById('add').open = true`);
    expect('with no helper the panel offers no button and says the bundled lessons still work', await js(`document.getElementById('index-note').textContent`).then((t) => /without the local helper/.test(t) && /bundled lessons work right away/.test(t)), true);
    expect('and nothing on the page still says to press Make an index', await js(`!/Make an index/.test(document.body.innerText)`), true);
    // A host that takes the status request and never answers must not leave the panel empty.
    stuck = true;
    await send('Page.navigate', { url: `http://127.0.0.1:${plain.address().port}/?stuck` });
    await until(`document.readyState === 'complete' && !!document.getElementById('lesson').value`);
    const waited = await until(`!document.getElementById('index-note').hidden`, 6000);
    expect('a status request that never answers is given up on and treated as no helper', waited && await js(`document.getElementById('make-index').hidden && /without the local helper/.test(document.getElementById('index-note').textContent)`), waited);
  } finally {
    plain.closeAllConnections();
    await new Promise((r) => plain.close(r));
  }
} catch (e) {
  fails.push(String(e.message || e));
  log(`FAIL ${e.message || e}`);
} finally {
  clearTimeout(killer);
  ws?.close();
  chrome.kill();
  await new Promise((r) => server.close(r));
  await fake.close();
}
log(`api calls: ${fake.calls.map((c) => `${c.method} ${c.path.replace(/(file|slrtx)_fake\d+/, ':id')}`).join(' | ')}`);
log(fails.length ? `PROXY UI CHECK FAIL (${fails.length})` : 'PROXY UI CHECK PASS');
fs.writeFileSync(path.join(outDir, 'proxy-ui-check.txt'), lines.join('\n') + '\n');
process.exit(fails.length ? 1 : 0);
