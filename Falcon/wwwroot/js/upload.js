// Chunked, resumable file upload (server side: Infrastructure/Storage/UploadEndpoints.cs).
//
//   const info = await uploadFile(file, 'chat', { onProgress: (p) => ..., signal });
//
// The file is sent in chunks (8 MB by default). If a chunk fails - Tor circuit dropped,
// Wi-Fi hiccup - the client asks the server how much arrived and continues from there,
// with a growing pause between attempts. XMLHttpRequest is used instead of fetch()
// because only it reports upload progress.

import { api, ApiError, messageFromProblem } from './api.js';
import { t } from './i18n.js';

let configPromise = null;

/** Server limits: { maxFileSize, chunkSize, freeSpace }. Cached for the page lifetime. */
export function uploadConfig() {
  configPromise ??= api('/api/uploads/config').catch((err) => { configPromise = null; throw err; });
  return configPromise;
}

// ---------- chunk size (a per-device setting in the account menu) ----------
// Smaller chunks lose less when a Tor circuit drops mid-chunk, but need more requests
// (each costs a round trip). The server sets the maximum (Files:ChunkSizeMB).

const CHUNK_KEY = 'falcon.upload.chunkKB';
const KB = 1024;
/** Choices in KB; only those up to the server maximum are offered. */
export const CHUNK_CHOICES_KB = [256, 512, 1024, 2048, 4096, 8192, 16384, 32768, 65536];
const ONION_AUTO_KB = 1024;

/** 'auto' or a size in KB. */
export function getChunkPref() {
  let saved = null;
  try { saved = localStorage.getItem(CHUNK_KEY); } catch { /* storage blocked */ }
  return CHUNK_CHOICES_KB.includes(Number(saved)) ? Number(saved) : 'auto';
}

export function setChunkPref(value) {
  try {
    if (value === 'auto') localStorage.removeItem(CHUNK_KEY);
    else localStorage.setItem(CHUNK_KEY, String(value));
  } catch { /* storage blocked */ }
}

/** Bytes per chunk for this device: the setting, capped by the server. Auto = 1 MB over Tor, else the server size. */
export function chunkSize(serverMax, pref = getChunkPref()) {
  const wanted = pref === 'auto'
    ? (location.hostname.endsWith('.onion') ? ONION_AUTO_KB * KB : serverMax)
    : pref * KB;
  return Math.min(wanted, serverMax);
}

/** Uploads one File. scope: 'personal' | 'shared' | 'chat'. Resolves with the file info from the server. */
// query: extra parameters for the "complete" call, e.g. "?voiceKbps=24" (server-side voice compression).
export async function uploadFile(file, scope, { onProgress = () => {}, signal, query = '' } = {}) {
  const cfg = await uploadConfig();
  if (file.size > cfg.maxFileSize) throw new ApiError(413, t('err.FileTooLarge'), 'FileTooLarge');

  const up = await api('/api/uploads', { method: 'POST', body: { name: file.name, size: file.size, scope } });
  const size = chunkSize(up.chunkSize); // the server accepts any chunk up to its own size
  let offset = 0;
  try {
    while (offset < file.size) {
      const start = offset;
      const blob = file.slice(start, Math.min(start + size, file.size));
      offset = await sendChunk(up.id, start, blob, (sent) => onProgress((start + sent) / file.size), signal);
    }
    onProgress(1);
    return await api(`/api/uploads/${up.id}/complete${query}`,{ method: 'POST' });
  } catch (err) {
    // Tell the server to drop the unfinished upload (otherwise the hourly cleanup does it).
    api(`/api/uploads/${up.id}`, { method: 'DELETE' }).catch(() => {});
    throw err;
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function sendChunk(id, offset, blob, onSent, signal) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await putChunk(id, offset, blob, onSent, signal);
    } catch (err) {
      const retryable = err.status === 0 || err.status === 409 || err.status >= 500;
      if (signal?.aborted || !retryable || attempt >= 6) throw err;

      await sleep(Math.min(30000, 1000 * 2 ** attempt)); // 2s, 4s, 8s, 16s, 30s
      // Maybe the chunk did arrive and only the answer was lost: ask the server.
      const status = await api(`/api/uploads/${id}`).catch(() => null);
      if (status && status.received !== offset) return status.received;
    }
  }
}

function putChunk(id, offset, blob, onSent, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(new ApiError(0, t('upload.cancelled'), 'aborted')); return; }

    const xhr = new XMLHttpRequest();
    xhr.open('PUT', `/api/uploads/${id}?offset=${offset}`);
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    xhr.upload.onprogress = (e) => onSent(e.loaded);

    xhr.onload = () => {
      let body = null;
      try { body = JSON.parse(xhr.responseText); } catch { /* not JSON */ }
      if (xhr.status >= 200 && xhr.status < 300) { resolve(body.received); return; }
      if (xhr.status === 401) { location.href = '/login.html'; }
      const { message, code } = messageFromProblem(body, xhr.status, xhr.statusText);
      reject(new ApiError(xhr.status, message, code));
    };
    xhr.onerror = () => reject(new ApiError(0, t('err.network'), 'network'));
    xhr.onabort = () => reject(new ApiError(0, t('upload.cancelled'), 'aborted'));

    const abort = () => xhr.abort();
    signal?.addEventListener('abort', abort, { once: true });
    xhr.onloadend = () => signal?.removeEventListener('abort', abort);

    xhr.send(blob);
  });
}

/** [IMG] / [VID] / [AUD] / [FILE] tag for a file kind returned by the server. */
export function kindTag(kind) {
  return { image: '[IMG]', video: '[VID]', audio: '[AUD]' }[kind] ?? '[FILE]';
}
