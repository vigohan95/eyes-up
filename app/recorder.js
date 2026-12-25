(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.QuestionRecorder = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  const LIMIT_MS = 60000;

  function release(stream) {
    if (stream) for (const track of stream.getTracks()) track.stop();
  }

  function create({ Recorder, getMedia, onState, onClip, limitMs = LIMIT_MS }) {
    let active = null;

    function close(session, state) {
      if (active !== session) return;
      active = null;
      clearTimeout(session.timeout);
      if (session.recorder?.state === 'recording') session.recorder.stop();
      release(session.stream);
      onState(state);
    }

    function cancel() {
      if (active) close(active, 'idle');
    }

    function stop() {
      const session = active;
      if (!session || session.recorder?.state !== 'recording') return;
      session.saving = true;
      clearTimeout(session.timeout);
      session.recorder.stop();
      release(session.stream);
      onState('finishing');
    }

    async function start(lessonId, at) {
      if (active) return;
      const session = {};
      active = session;
      onState('requesting', at);
      try {
        const stream = await getMedia({ video: true, audio: false });
        // Cancel or switch lessons while the permission prompt is open.
        if (active !== session) return release(stream);
        session.stream = stream;
        const recorder = session.recorder = new Recorder(stream);
        const chunks = [];
        recorder.ondataavailable = ({ data }) => {
          if (active === session && data.size) chunks.push(data);
        };
        recorder.onerror = () => close(session, 'error');
        recorder.onstop = () => {
          if (active !== session) return;
          if (!session.saving || !chunks.length) return close(session, 'error');
          const clip = new Blob(chunks, { type: chunks[0].type || recorder.mimeType });
          close(session, 'idle');
          onClip({ lessonId, at, clip });
        };
        recorder.start();
        session.timeout = setTimeout(stop, limitMs);
        onState('recording', at, stream);
      } catch {
        close(session, 'error');
      }
    }

    return { start, stop, cancel };
  }

  // The file name is all that travels with a saved clip, so it says which lesson and where in it.
  function clipName(title, at, type) {
    const base = String(title).replace(/\.(mp4|webm|mov|m4v|mkv|ogv|avi)$/i, '').replace(/[^\w.-]+/g, '_').replace(/^_+|_+$/g, '') || 'lesson';
    const s = Math.max(0, Math.floor(at));
    return `${base}-question-at-${Math.floor(s / 60)}m${String(s % 60).padStart(2, '0')}s.${/mp4/.test(type) ? 'mp4' : 'webm'}`;
  }

  return { create, clipName, LIMIT_MS };
});
