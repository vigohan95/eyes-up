(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./gaps.js'));
  else root.Notebook = factory(root.GapJump);
})(typeof self !== 'undefined' ? self : this, function (G) {
  const STALE = 'Deleted in another tab';

  function restoreNote(note, timeline) {
    if (note.kind === 'time') return G.timeNote(note.at);
    // A reopened file may have no index, or a different one under the same id.
    const [match] = G.markConfused([], timeline, note.at);
    return ['kind', 'rowId', 'label', 'jumpTo'].every((key) => match[key] === note[key])
      ? match : G.timeNote(note.at);
  }

  function create() {
    const connection = new Promise((resolve, reject) => {
      const request = indexedDB.open('iris5-notes', 1);
      request.onupgradeneeded = () => {
        // A fresh name, so no tab still running the first prototype can hold an upgrade back.
        const db = request.result;
        db.createObjectStore('entries', { autoIncrement: true }).createIndex('lesson', 'lessonId');
        db.createObjectStore('meta');
      };
      request.onsuccess = () => {
        // Another tab may open a newer version; holding this one open would block it.
        request.result.onversionchange = () => request.result.close();
        resolve(request.result);
      };
      request.onerror = () => reject(request.error);
    });

    function run(stores, mode, action) {
      return connection.then((db) => new Promise((resolve, reject) => {
        const tx = db.transaction(stores, mode);
        let result;
        action(tx, (value) => { result = value; });
        // A write request can succeed before the transaction fails for lack of space.
        tx.oncomplete = () => resolve(result);
        tx.onabort = () => reject(tx.error || new DOMException(STALE, 'AbortError'));
      }));
    }

    const readEpoch = () => run(['meta'], 'readonly', (tx, done) => {
      const r = tx.objectStore('meta').get('epoch');
      r.onsuccess = () => done(r.result ?? 0);
    });
    // Every delete bumps the epoch, so a save started before it fails instead of bringing data back.
    // One number only ever goes up; reads wait for the first lookup so nothing saves before it.
    let latest = 0;
    const raise = (epoch) => { latest = Math.max(latest, epoch); return latest; };
    const ready = readEpoch().then(raise);
    ready.catch(() => {});
    return {
      read: (lessonId) => ready.then(() => run(['entries'], 'readonly', (tx, done) => {
        const r = tx.objectStore('entries').index('lesson').getAll(lessonId);
        r.onsuccess = () => done(r.result);
      })),
      add(entry, epoch = latest) {
        return ready.then(() => run(['entries', 'meta'], 'readwrite', (tx, done) => {
          const r = tx.objectStore('meta').get('epoch');
          r.onsuccess = () => {
            if ((r.result ?? 0) !== epoch) return tx.abort();
            const added = tx.objectStore('entries').add(entry);
            added.onsuccess = () => done(added.result);
          };
        }));
      },
      async clear() {
        const epoch = await run(['entries', 'meta'], 'readwrite', (tx, done) => {
          const meta = tx.objectStore('meta');
          const r = meta.get('epoch');
          r.onsuccess = () => {
            const next = (r.result ?? 0) + 1;
            tx.objectStore('entries').clear();
            meta.put(next, 'epoch');
            done(next);
          };
        });
        return raise(epoch);
      },
      epoch: () => latest,
      refresh: () => readEpoch().then(raise),
      // A delete notice older than one this tab already knows about must not wipe newer notes.
      heard(epoch) {
        if (!Number.isFinite(epoch) || epoch <= latest) return false;
        raise(epoch);
        return true;
      },
    };
  }

  const isStale = (err) => err?.message === STALE;

  return { create, restoreNote, isStale };
});
