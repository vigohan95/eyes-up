function setupQuestions(video, lesson, notebook, leaveLesson = () => {}) {
  const byId = (id) => document.getElementById(id);
  const record = byId('record-question');
  const status = byId('record-status');
  const camera = byId('camera');
  const player = byId('question-player');
  const finish = byId('finish');
  const discard = byId('discard');
  const remaining = byId('remaining');
  const back = byId('back');
  const supported = Boolean(window.MediaRecorder && navigator.mediaDevices?.getUserMedia);
  let timer;
  let url;
  let busy = false;
  let capturing = false;
  let locked = true;
  let startedIn = null;

  const recorder = QuestionRecorder.create({
    Recorder: window.MediaRecorder,
    getMedia: (options) => navigator.mediaDevices.getUserMedia(options),
    onState: change,
    onClip: save,
  });

  function update(disabled) {
    locked = Boolean(disabled);
    record.disabled = locked || busy || !supported || video.readyState < 1 || Boolean(video.error);
    if (!supported) status.textContent = 'Camera recording needs a supported browser on HTTPS or localhost.';
    for (const button of byId('questions').querySelectorAll('button')) button.disabled = busy || locked;
  }

  function change(state, at, stream) {
    clearInterval(timer);
    capturing = state === 'requesting' || state === 'recording';
    busy = capturing || state === 'finishing';
    record.hidden = busy;
    discard.hidden = !busy;
    finish.hidden = finish.disabled = state !== 'recording';
    remaining.hidden = camera.hidden = !stream;
    video.hidden = Boolean(stream);
    camera.srcObject = stream || null;
    update(locked);
    if (stream) {
      const end = Date.now() + QuestionRecorder.LIMIT_MS;
      const tick = () => { remaining.textContent = Math.max(0, Math.ceil((end - Date.now()) / 1000)) + 's left'; };
      tick();
      timer = setInterval(tick, 500);
      status.textContent = 'Recording your question at ' + GapJump.fmt(at) + '.';
      finish.focus({ preventScroll: true });
    } else if (state === 'requesting') {
      status.textContent = 'Allow camera access to sign a question at ' + GapJump.fmt(at) + '.';
    } else if (state === 'error') {
      status.textContent = 'No video saved. Check your camera and its permission, then try again.';
    } else {
      status.textContent = state === 'finishing' ? 'Finishing recording…' : '';
    }
  }

  async function save(entry) {
    const l = lesson();
    l.questions ??= [];
    l.questions.push(entry);
    render();
    status.textContent = 'Saving in this browser…';
    let saved = false;
    try {
      await notebook.add(entry, startedIn);
      saved = true;
    } catch (err) {
      byId('storage').textContent = Notebook.isStale(err)
        ? 'Notes and questions were deleted in another tab.'
        : 'A question could not be saved. It is only available in this tab until reload.';
    }
    if (lesson() === l && l.questions.at(-1) === entry && !busy && !url) {
      status.textContent = saved ? 'Saved your question at ' + GapJump.fmt(entry.at) + ' in this browser.' : 'Not saved. Keep this tab open.';
    }
  }

  function closePlayer() {
    if (!url) return;
    player.pause();
    player.removeAttribute('src');
    player.load();
    URL.revokeObjectURL(url);
    url = null;
    player.hidden = back.hidden = true;
    video.hidden = false;
    status.textContent = '';
  }

  function replay(entry) {
    leaveLesson();
    video.pause();
    closePlayer();
    video.hidden = true;
    player.hidden = back.hidden = false;
    status.textContent = 'Your question at ' + GapJump.fmt(entry.at);
    const source = URL.createObjectURL(entry.clip);
    url = source;
    player.src = source;
    player.play().catch(() => {
      if (url === source) status.textContent = 'Press play to review your question.';
    });
  }

  function render() {
    const items = (lesson().questions || []).map((entry, i) => {
      const row = document.createElement('li');
      row.className = 'bar';
      const play = document.createElement('button');
      play.type = 'button';
      play.className = 'replay';
      play.textContent = 'Play question ' + (i + 1);
      play.addEventListener('click', () => replay(entry));
      const original = document.createElement('button');
      original.type = 'button';
      original.className = 'original';
      original.textContent = 'Play lesson at ' + GapJump.fmt(entry.at);
      original.addEventListener('click', () => {
        leaveLesson();
        closePlayer();
        GapJump.jump(video, entry.at);
      });
      const keep = document.createElement('button');
      keep.type = 'button';
      keep.className = 'keep';
      keep.textContent = 'Save clip ' + (i + 1);
      keep.addEventListener('click', () => {
        const link = document.createElement('a');
        const href = URL.createObjectURL(entry.clip);
        link.href = href;
        link.download = QuestionRecorder.clipName(lesson().title, entry.at, entry.clip.type);
        link.click();
        // The browser reads the clip after the click returns, and a "save as" dialog can sit open for a while.
        setTimeout(() => URL.revokeObjectURL(href), 60000);
        status.textContent = 'Saved to this device as ' + link.download + '. Nothing was uploaded; send the file yourself.';
      });
      row.append(play, original, keep);
      return row;
    });
    byId('questions').replaceChildren(...items);
    byId('questions-empty').hidden = items.length > 0;
    update(locked);
  }

  function reset() {
    recorder.cancel();
    closePlayer();
    if (supported) status.textContent = '';
  }

  record.addEventListener('click', () => {
    if (document.hidden) return;
    const at = video.currentTime;
    leaveLesson();
    video.pause();
    closePlayer();
    // A clip belongs to the storage it was started in, even if it is saved after a delete.
    startedIn = notebook.epoch();
    recorder.start(lesson().id, at);
  });
  finish.addEventListener('click', recorder.stop);
  discard.addEventListener('click', recorder.cancel);
  back.addEventListener('click', closePlayer);
  video.addEventListener('play', () => {
    if (video.paused) return;
    closePlayer();
    if (busy) video.pause();
    // Once the lesson is playing again the "Saved" line has been read; left up, it reads as if it were about this moment.
    else if (status.textContent.startsWith('Saved ')) status.textContent = '';
  });
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden || !capturing) return;
    recorder.cancel();
    status.textContent = 'Recording cancelled when you left the tab. No video saved.';
  });
  window.addEventListener('pagehide', reset);

  return { update, render, reset };
}
