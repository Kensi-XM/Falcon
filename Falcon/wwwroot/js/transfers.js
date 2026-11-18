// Upload manager that lives for the whole page, not for one panel.
// Switching sections no longer stops uploads: panels only start them and watch progress.
//
//   const item = transfers.start(file, 'shared');   // 'personal' | 'shared' | 'chat'
//   const off = transfers.subscribe((item) => ...);  // called on every progress/state change
//   transfers.cancel(item);
//
// item = { id, file, scope, progress (0..1), state: 'uploading' | 'done' | 'error' | 'cancelled',
//          result (server file info when done), error (message), promise }
// Closing or reloading the tab still stops uploads - the browser asks first.

import { uploadFile } from './upload.js';

let nextId = 1;
const active = new Set();
const listeners = new Set();

function emit(item) {
  listeners.forEach((fn) => { try { fn(item); } catch (err) { console.error(err); } });
}

/** Starts uploading a File. Returns the tracking item at once. */
export function start(file, scope, { query = '' } = {}) {
  const ctrl = new AbortController();
  const item = { id: nextId++, file, scope, progress: 0, state: 'uploading', result: null, error: null, ctrl };
  active.add(item);

  let lastEmit = 0;
  item.promise = uploadFile(file, scope, {
    signal: ctrl.signal,
    query,
    onProgress: (p) => {
      item.progress = p;
      // Progress events come very often - redraw at most ~5 times a second.
      const now = performance.now();
      if (now - lastEmit > 200 || p === 1) { lastEmit = now; emit(item); }
    },
  }).then((result) => {
    item.state = 'done';
    item.result = result;
    return result;
  }, (err) => {
    item.state = ctrl.signal.aborted ? 'cancelled' : 'error';
    item.error = err.message;
    return null;
  }).finally(() => {
    active.delete(item);
    emit(item);
  });

  emit(item);
  return item;
}

export function cancel(item) {
  if (item.state === 'uploading') item.ctrl.abort();
}

/** Uploads still running. */
export const list = () => [...active];

export function subscribe(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

// Ask before closing / reloading the tab while something is still uploading.
window.addEventListener('beforeunload', (e) => {
  if (active.size) { e.preventDefault(); e.returnValue = ''; }
});
