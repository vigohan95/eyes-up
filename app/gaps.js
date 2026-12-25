(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.GapJump = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  // Pauses shorter than this are normal breathing room between signs.
  const MIN_GAP = 2.0;
  // Jump a little before the gap so the last captioned sign is visible again.
  const LEAD = 1.0;
  // Rewinding further than this loses the student's place more than it helps.
  const MAX_REWIND = 10.0;

  // Half speed is slow enough to read fingerspelling and still looks like signing.
  const SLOW = 0.5;
  // With no index to say where a sign starts, this much is replayed.
  const BACK = 5.0;
  // A replay stops a little past its end; pressing again within this must repeat it, not move on to the next row.
  const OVERRUN = 0.3;

  // Receipt times are float seconds; 4.1 - 2.1 is 1.9999999999999996, so compare in whole ms.
  const ms = (x) => Math.round(x * 1000);

  function sortedSegments(receipt) {
    return (receipt.segments || []).slice().sort((a, b) => a.start - b.start);
  }

  function findGaps(receipt, opts = {}) {
    const minGap = ms(opts.minGap ?? MIN_GAP);
    const duration = receipt.usage?.input_seconds ?? null;
    const segs = sortedSegments(receipt);
    const gaps = [];
    let cursor = 0;
    let prev = null;
    for (const seg of segs) {
      if (ms(seg.start) - ms(cursor) >= minGap) gaps.push(gap(cursor, seg.start, prev, seg));
      if (seg.end > cursor) {
        cursor = seg.end;
        prev = seg;
      }
    }
    if (duration !== null && ms(duration) - ms(cursor) >= minGap) gaps.push(gap(cursor, duration, prev, null));
    return gaps;
  }

  function gap(start, end, before, after) {
    return {
      start,
      end,
      length: round3(end - start),
      before: before ? before.id : null,
      after: after ? after.id : null,
      jumpTo: Math.max(0, round3(start - LEAD)),
    };
  }

  function buildTimeline(receipt, opts = {}) {
    const rows = sortedSegments(receipt).map((s) => ({
      kind: 'segment', id: s.id, start: s.start, end: s.end, text: s.text, jumpTo: s.start,
    }));
    for (const g of findGaps(receipt, opts)) {
      rows.push({ kind: 'gap', id: `gap_${g.start}`, start: g.start, end: g.end, length: g.length, before: g.before, text: gapText(g.length), jumpTo: g.jumpTo });
    }
    return rows.sort((a, b) => a.start - b.start || (a.kind === 'gap' ? -1 : 1));
  }

  // A gap may be a pause or a missed sign; we can't tell, so the student decides by rewatching.
  function gapText(length) {
    return `No captions for ${length.toFixed(1)} seconds. Replay the original video.`;
  }

  // A "didn't get it" press lands on whatever covers that moment, captioned or not.
  function rowAt(timeline, t) {
    let hit = null;
    for (const row of timeline) {
      if (row.start <= t && t < row.end) hit = row;
    }
    if (hit) return hit;
    // In a short pause, the sign the student just saw is the one that finished last,
    // not the one that started last (a long segment can enclose a short one).
    let last = null;
    for (const row of timeline) {
      if (row.end <= t && (!last || row.end > last.end)) last = row;
    }
    // Before the first caption there is nothing to point at but the moment itself.
    return last;
  }

  function markConfused(notes, timeline, raw) {
    // Pick the row from the stored time, or a reload can land on the other side of a caption edge.
    const t = round3(raw);
    // An index with no captions at all says nothing about where the student is.
    const row = timeline.some((r) => r.kind === 'segment') ? rowAt(timeline, t) : null;
    // Before the first caption there is no missed stretch to replay, only the moment itself.
    if (!row || (row.kind === 'gap' && row.before === null)) return notes.concat(timeNote(t));
    const note = {
      at: round3(t),
      rowId: row.id,
      kind: row.kind,
      jumpTo: Math.max(row.jumpTo, round3(t - MAX_REWIND)),
      label: row.kind === 'gap'
        ? `No captions ${fmt(row.start)}–${fmt(row.end)}`
        : row.text,
    };
    return notes.concat(note);
  }

  // Without an index for this video the only honest anchor is the playback time itself.
  function timeNote(t) {
    return { at: round3(t), rowId: null, kind: 'time', jumpTo: Math.max(0, round3(t - LEAD)), label: `Marked at ${fmt(t)}` };
  }

  // What a slow replay covers: the stretch just jumped to if the player is still in it, else the row under the player.
  function stretchAt(timeline, raw, last) {
    const t = round3(raw);
    if (last && t >= last.from - 0.05 && t <= last.to + OVERRUN) return { from: last.from, to: last.to };
    const row = rowAt(timeline, t);
    // A pause shorter than MIN_GAP has no row of its own; there the sign to see again is the one that just ended.
    const s = row && t <= row.end + MIN_GAP ? { from: row.jumpTo, to: row.end } : { from: Math.max(0, round3(t - BACK)), to: t };
    return s.to - s.from > 0.2 ? s : null;
  }

  function jump(player, seconds) {
    player.currentTime = seconds;
    if (typeof player.play === 'function') {
      const p = player.play();
      if (p && typeof p.catch === 'function') p.catch(() => {});
    }
    return seconds;
  }

  // Click delegation so the same handler works for timeline rows, search hits and saved notes.
  function bindJumps(container, player, onJump) {
    container.addEventListener('click', (ev) => {
      const el = ev.target.closest ? ev.target.closest('[data-jump]') : ev.target;
      if (!el || el.dataset.jump === undefined) return;
      const t = jump(player, Number(el.dataset.jump));
      if (onJump) onJump(t, el);
    });
  }

  function fmt(sec) {
    // Round first, otherwise 59.99 prints as 0:60.0.
    const tenths = Math.round(sec * 10);
    const m = Math.floor(tenths / 600);
    const s = ((tenths - m * 600) / 10).toFixed(1).padStart(4, '0');
    return `${m}:${s}`;
  }

  function round3(x) {
    return Math.round(x * 1000) / 1000;
  }

  return { MIN_GAP, LEAD, MAX_REWIND, SLOW, findGaps, buildTimeline, rowAt, markConfused, timeNote, stretchAt, jump, bindJumps, fmt, gapText };
});
