(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./gaps.js'));
  else root.Lessons = factory(root.GapJump);
})(typeof self !== 'undefined' ? self : this, function (G) {
  // Container durations drift a little from what the API measured; a different video is off by seconds.
  const DURATION_TOLERANCE = 0.5;

  // subtle.digest has no streaming API; hashing fixed chunks then the chunk digests
  // covers every byte without holding an hour-long lesson in memory at once.
  const HASH_CHUNK = 8 * 1024 * 1024;

  async function sha256(buf) {
    return new Uint8Array(await crypto.subtle.digest('SHA-256', buf));
  }

  // Name, size and mtime can all match for two different exports, so key on the whole content.
  async function fileKey(file) {
    const n = Math.max(1, Math.ceil(file.size / HASH_CHUNK));
    const all = new Uint8Array(8 + n * 32);
    new DataView(all.buffer).setFloat64(0, file.size);
    for (let i = 0; i < n; i++) {
      const part = await file.slice(i * HASH_CHUNK, (i + 1) * HASH_CHUNK).arrayBuffer();
      all.set(await sha256(part), 8 + i * 32);
    }
    const hex = [...(await sha256(all))].map((b) => b.toString(16).padStart(2, '0')).join('');
    return `file:${hex.slice(0, 32)}:${file.size}`;
  }

  // Notes built from an index we no longer trust keep only their moment in the video.
  function demote(notes) {
    return notes.map((n) => (n.kind === 'time' ? n : G.timeNote(n.at)));
  }

  // Receipt ids can repeat or be missing in hand-made files; the captions themselves are what notes point at.
  function sameIndex(a, b) {
    const flat = (r) => JSON.stringify(r.segments.map((x) => [x.id, x.start, x.end, x.text]));
    return a.usage?.input_seconds === b.usage?.input_seconds && flat(a) === flat(b);
  }

  function badSegment(segments, length) {
    for (const s of segments) {
      if (!s || typeof s !== 'object') return 'a caption entry is empty';
      if (typeof s.id !== 'string' || typeof s.text !== 'string') return 'a caption is missing its id or text';
      if (![s.start, s.end].every(Number.isFinite) || s.start < 0 || s.end <= s.start) return `caption ${s.id} has bad times`;
      if (s.end > length + DURATION_TOLERANCE) return `caption ${s.id} ends at ${s.end.toFixed(1)} s, past the ${length.toFixed(1)} s video`;
    }
    return null;
  }

  function create() {
    const lessons = new Map();

    function get(id) {
      const l = lessons.get(id);
      if (!l) throw new Error(`no lesson ${id}`);
      return l;
    }

    function add({ id, title, src = null, receipt = null }) {
      if (lessons.has(id)) return lessons.get(id);
      const l = { id, title, src, duration: null, receipt: null, timeline: [], notes: [], status: 'No index yet. Marks are saved by playback time.' };
      lessons.set(id, l);
      if (receipt) {
        l.bundled = receipt;
        attachReceipt(id, receipt);
      }
      return l;
    }

    function check(l, receipt) {
      if (!receipt || typeof receipt !== 'object' || !Array.isArray(receipt.segments)) return 'That file is not a translation receipt.';
      if (receipt.status !== 'completed') return `Translation is ${receipt.status}, not finished.`;
      const want = receipt.usage?.input_seconds;
      // Without a length there is nothing to tie the index to this video.
      if (typeof want !== 'number' || !Number.isFinite(want) || want <= 0) return 'This index has no video length, so it can\'t be matched to a video. Not attached.';
      // The app sends lesson_id in metadata when it creates a translation; the API echoes it back.
      const owner = receipt.metadata?.lesson_id;
      if (owner !== undefined && owner !== l.id) return 'This index was made for a different video. Not attached.';
      const bad = badSegment(receipt.segments, want);
      if (bad) return `This index is damaged: ${bad}. Not attached.`;
      if (l.duration !== null && !Number.isFinite(l.duration)) return 'This video\'s length can\'t be read, so the index can\'t be checked. Not attached.';
      if (l.duration !== null && Math.abs(want - l.duration) > DURATION_TOLERANCE) {
        return `This index is for a ${want.toFixed(1)} s video, but this video is ${l.duration.toFixed(1)} s. Not attached.`;
      }
      return null;
    }

    function statusFor(receipt) {
      const base = receipt.metadata?.simulated ? 'Index: simulated receipt, invented text.' : `Index: ${receipt.model}.`;
      return receipt.metadata?.lesson_id === undefined ? `${base} Matched by length only, not verified.` : base;
    }

    function attachReceipt(id, receipt, { waitForDuration = false } = {}) {
      const l = get(id);
      const problem = check(l, receipt);
      if (problem) return { ok: false, reason: problem };
      // A file picked before metadata arrives must not supply captions to new marks or exports yet.
      if (waitForDuration && l.duration === null) {
        l.pendingReceipt = receipt;
        l.status = 'Waiting for the video length to check this index.';
        return { ok: true };
      }
      const timeline = G.buildTimeline(receipt);
      if (l.receipt && !sameIndex(l.receipt, receipt)) l.notes = demote(l.notes);
      l.receipt = receipt;
      l.timeline = timeline;
      l.status = statusFor(receipt);
      return { ok: true };
    }

    // The player reports the real length only after metadata loads, so the check runs again then.
    function setDuration(id, seconds) {
      const l = get(id);
      if (Number.isFinite(seconds)) l.lastLength = seconds;
      l.duration = seconds;
      const problem = l.receipt && check(l, l.receipt);
      if (problem) {
        l.receipt = null;
        l.timeline = [];
        l.notes = demote(l.notes);
        l.status = problem;
      }
      if (l.pendingReceipt) {
        const pending = l.pendingReceipt;
        l.pendingReceipt = null;
        const result = attachReceipt(id, pending);
        if (!result.ok) l.status = l.receipt ? statusFor(l.receipt) : result.reason;
        return result;
      }
      return problem ? { ok: false, reason: problem } : { ok: true };
    }

    function mark(id, t) {
      const l = get(id);
      l.notes = G.markConfused(l.notes, l.timeline, t);
      return l.notes[l.notes.length - 1];
    }

    return { add, get, attachReceipt, setDuration, mark, list: () => [...lessons.values()] };
  }

  const NUMBER_WORDS = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten',
    'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen', 'twenty'];

  // Captions spell numbers and initialisms however the model felt like; students type them their own way.
  function words(text) {
    const flat = text.toLowerCase()
      .replace(/[‘’ʼ]/g, "'")
      .replace(/\b(?:\p{L}\.){2,}/gu, (m) => m.replace(/\./g, ''));
    return (flat.match(/[\p{L}\p{N}']+/gu) || []).map((w) => {
      const i = NUMBER_WORDS.indexOf(w);
      return i >= 0 ? String(i) : w;
    });
  }

  // Crude on purpose: only the endings that turn a sign gloss into an English verb or plural.
  function stem(w) {
    if (w.length > 5 && w.endsWith('ing')) return w.slice(0, -3);
    if (w.length > 4 && w.endsWith('ed')) return w.slice(0, -2);
    if (w.length > 3 && w.endsWith('s') && !w.endsWith('ss')) return w.slice(0, -1);
    return w;
  }

  // "1" must not find "10" once number words are digits.
  function matches(word, term) {
    if (/^\d+$/.test(term)) return word === term;
    return word.startsWith(term) || stem(word) === stem(term);
  }

  // Every query word has to start a caption word or share its stem; exact word hits sort first.
  function search(timeline, query) {
    const q = words(query);
    if (!q.length) return [];
    const hits = [];
    for (const row of timeline) {
      if (row.kind !== 'segment') continue;
      const w = words(row.text);
      if (!q.every((term) => w.some((x) => matches(x, term)))) continue;
      hits.push({ row, exact: q.every((term) => w.includes(term)) });
    }
    return hits.sort((a, b) => (b.exact - a.exact) || (a.row.start - b.row.start)).map((h) => h.row);
  }

  function vttTime(sec) {
    const total = Math.round(sec * 1000);
    const h = Math.floor(total / 3600000);
    const m = Math.floor(total / 60000) % 60;
    const s = Math.floor(total / 1000) % 60;
    const pad = (n, w = 2) => String(n).padStart(w, '0');
    return `${pad(h)}:${pad(m)}:${pad(s)}.${pad(total % 1000, 3)}`;
  }

  // Cue text can't contain "-->" or raw markup characters.
  function vttText(text) {
    return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\r?\n/g, ' ');
  }

  function vtt(cues, note) {
    const out = ['WEBVTT', ''];
    if (note) out.push(`NOTE ${note}`, '');
    // A cue clipped at the end can round to zero length, which players reject.
    cues = cues.filter((c) => Math.round(c.end * 1000) > Math.round(c.start * 1000));
    cues.sort((a, b) => a.start - b.start);
    cues.forEach((c, i) => out.push(String(i + 1), `${vttTime(c.start)} --> ${vttTime(c.end)}`, vttText(c.text), ''));
    return out.join('\n');
  }

  // Captions alone: marks on top would stack a second line over the signer's hands.
  // The API may run a caption a little past the container's end; players choke on cues past it.
  function captionsVTT(lesson) {
    const length = lesson.duration ?? lesson.receipt?.usage?.input_seconds ?? Infinity;
    const cues = lesson.timeline
      .filter((r) => r.kind === 'segment' && r.start < length)
      .map((r) => ({ start: r.start, end: Math.min(r.end, length), text: r.text }));
    return vtt(cues, lesson.receipt?.metadata?.simulated ? 'simulated receipt, invented text' : null);
  }

  // Marks as their own track, each kept inside the video.
  function marksVTT(lesson) {
    // A video that failed to decode reports NaN; the marks are still the student's and still exportable.
    const length = Number.isFinite(lesson.duration) ? lesson.duration : (lesson.lastLength ?? lesson.receipt?.usage?.input_seconds ?? Infinity);
    const cues = lesson.notes.map((n) => {
      const end = Math.min(n.at + 2, length);
      const start = end - n.at < 0.5 ? Math.max(0, end - 0.5) : n.at;
      return { start, end, text: n.label };
    });
    return vtt(cues, 'my marks');
  }

  return { DURATION_TOLERANCE, HASH_CHUNK, fileKey, create, search, captionsVTT, marksVTT, vttTime, words, stem };
});
