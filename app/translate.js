(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.Translate = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  // Talks to proxy.js on the same origin; the Sign-Speak key never reaches the page.
  // The helper gives up after 15 minutes; past that the page stops waiting too.
  async function requestIndex({ file, lessonId, model = 'iris.5.glance', hint = '', base = '', fetch = globalThis.fetch, timeoutMs = 16 * 60 * 1000, onCleanup }) {
    const signal = AbortSignal.timeout(timeoutMs);
    const url = `${base}/api/translate?lesson_id=${encodeURIComponent(lessonId)}&model=${encodeURIComponent(model)}${hint.trim() ? `&hint=${encodeURIComponent(hint.trim())}` : ''}`;
    let res;
    try {
      res = await fetch(url, { method: 'POST', body: file, signal, headers: { 'x-iris5': '1', 'content-type': 'application/octet-stream' } });
    } catch (e) {
      if (signal.aborted) throw new Error('The index took too long. Ask again later; a job already started is picked up, not started again.');
      throw new Error('Can\'t reach the local helper. Start it again with SIGNSPEAK_API_KEY set (node app/proxy.js), then try again.');
    }
    let data = null;
    try { data = await res.json(); } catch { data = null; }
    if (!res.ok || !data || !data.receipt) throw new Error(data?.error?.message || `The local helper answered ${res.status}.`);
    if (onCleanup) onCleanup(data.file_deleted === true, data.reused === true);
    return data.receipt;
  }

  return { requestIndex };
});
