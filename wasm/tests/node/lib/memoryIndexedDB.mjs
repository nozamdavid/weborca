/** The part of IndexedDB that autosave.ts uses. `mode` selects how it fails. */
export function memoryIndexedDB() {
  const records = new Map();
  const later = callback => queueMicrotask(callback);
  const db = { records, mode: 'ok', open() {
    const request = {};
    if (db.mode === 'blocked') return request;
    later(() => {
      if (db.mode === 'openFails') { request.error = new Error('open failed'); request.onerror(); return; }
      request.result = { close() {}, transaction };
      request.onsuccess();
    });
    return request;
  } };
  function transaction() {
    const writes = [], tx = { error: null };
    let pending = 0, done = false;
    const settle = () => later(() => {
      if (pending || done) return;
      done = true;
      if (!tx.error) for (const write of writes) write();
      if (tx.error) tx.onabort(); else tx.oncomplete();
    });
    const answer = (read, write) => {
      const request = {};
      pending++;
      later(() => {
        if (write) writes.push(write);
        request.result = read?.();
        // As in a browser, an exception in a handler aborts the transaction.
        try { request.onsuccess?.(); } catch (err) { tx.error = err; }
        pending--;
        settle();
      });
      return request;
    };
    tx.abort = () => { tx.error ??= new Error('aborted'); };
    tx.objectStore = () => ({
      get: key => answer(() => structuredClone(records.get(key))),
      put: (value, key) => {
        if (db.mode === 'putThrows') throw Object.assign(new Error('cannot be cloned'), { name: 'DataCloneError' });
        if (db.mode === 'quota') tx.error = Object.assign(new Error('full'), { name: 'QuotaExceededError' });
        const copy = structuredClone(value);
        return answer(() => key, () => records.set(key, copy));
      },
      delete: key => answer(undefined, () => records.delete(key)),
      count: () => answer(() => records.size),
      openCursor() {
        const entries = [...records];
        const request = answer(() => cursor());
        const cursor = () => entries.length ? { key: entries[0][0], value: structuredClone(entries[0][1]),
          delete() { const [key] = entries[0]; answer(undefined, () => records.delete(key)); },
          continue() {
            entries.shift();
            pending++;
            later(() => {
              request.result = cursor();
              try { request.onsuccess(); } catch (err) { tx.error = err; }
              pending--;
              settle();
            });
          } } : null;
        return request;
      },
    });
    settle();
    return tx;
  }
  return db;
}
