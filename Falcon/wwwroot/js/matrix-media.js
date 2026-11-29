// Matrix attachments for the MATRIX panel: download, decrypt, encrypt, upload.
//
// Encrypted rooms keep files encrypted on the server too (Matrix "encrypted attachments", v2):
// the file is encrypted here with a fresh AES-256-CTR key, the ciphertext is uploaded, and the
// key, IV and SHA-256 of the ciphertext travel inside the (end-to-end encrypted) message.
// Receiving is the reverse; a wrong hash means a tampered file - it is refused.
// Everything goes through Falcon (/api/matrix/hs, the same pass-through as the messages), with
// the Matrix access token: the homeserver needs it for media (authenticated media, Matrix 1.11).

// ---------- base64 (unpadded, and the URL-safe flavour of JWK) ----------
function toB64(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s).replace(/=+$/, '');
}
function fromB64(s) {
  const std = s.replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(std + '='.repeat((4 - (std.length % 4)) % 4));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

// ---------- encryption (the Matrix attachment format) ----------
/** Encrypts a file's bytes; returns the ciphertext and the `file` info for the message (without url). */
export async function encryptAttachment(plain) {
  const key = await crypto.subtle.generateKey({ name: 'AES-CTR', length: 256 }, true, ['encrypt', 'decrypt']);
  // 64 random bits + a 64-bit counter starting at 0 (what every Matrix client does).
  const iv = new Uint8Array(16);
  crypto.getRandomValues(iv.subarray(0, 8));
  const data = await crypto.subtle.encrypt({ name: 'AES-CTR', counter: iv, length: 64 }, key, plain);
  const jwk = await crypto.subtle.exportKey('jwk', key);
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', data));
  return {
    data,
    info: {
      v: 'v2',
      key: { kty: 'oct', key_ops: ['encrypt', 'decrypt'], alg: 'A256CTR', k: jwk.k, ext: true },
      iv: toB64(iv),
      hashes: { sha256: toB64(hash) },
    },
  };
}

/** Decrypts an attachment (the message's `file` info); refuses it when the hash does not match. */
export async function decryptAttachment(data, file) {
  const want = file.hashes?.sha256;
  if (!want) throw new Error('no hash');
  const got = toB64(new Uint8Array(await crypto.subtle.digest('SHA-256', data)));
  if (got !== want.replace(/=+$/, '')) throw new Error('the file was changed (hash mismatch)');
  const key = await crypto.subtle.importKey('jwk', file.key,{ name: 'AES-CTR' }, false, ['decrypt']);
  return crypto.subtle.decrypt({ name: 'AES-CTR', counter: fromB64(file.iv), length: 64 }, key, data);
}

// ---------- transfer ----------
/** Downloads an mxc:// file through Falcon (authenticated media). */
export async function fetchMedia(client, mxc) {
  // mxc://server/id -> <Falcon's pass-through>/_matrix/client/v1/media/download/server/id
  // (built here: the SDK's own helper drops the /api/matrix/hs part of the address).
  const m = /^mxc:\/\/([A-Za-z0-9.:[\]-]+)\/([A-Za-z0-9_-]+)$/.exec(mxc);
  if (!m) throw new Error('bad media address');
  const url = `${client.baseUrl}/_matrix/client/v1/media/download/${encodeURIComponent(m[1])}/${m[2]}`;
  const res = await fetch(url, { credentials: 'same-origin', headers: { Authorization: `Bearer ${client.getAccessToken()}` } });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.arrayBuffer();
}

// Types a browser may show inline from a blob: URL of this page. Anything else (SVG and HTML
// above all - they could run script in Falcon's origin when opened) becomes a plain download.
const SAFE_INLINE = /^(image\/(png|jpeg|gif|webp|avif)|audio\/[\w.+-]+|video\/(mp4|webm|ogg|quicktime))$/;
export const safeType = (type) => {
  const bare = String(type ?? '').split(';')[0].trim().toLowerCase(); // "audio/webm;codecs=opus" -> "audio/webm"
  return SAFE_INLINE.test(bare) ? bare : 'application/octet-stream';
};

/** What kind of message a file becomes. */
export function msgtypeOf(file) {
  const type = file.type || '';
  if (/^image\/(png|jpeg|gif|webp|avif)$/.test(type)) return 'm.image';
  if (type.startsWith('video/')) return 'm.video';
  if (type.startsWith('audio/')) return 'm.audio';
  return 'm.file';
}

/** Width / height of a picture, length of a sound or video - for the message's info (best effort). */
export async function describe(file) {
  const info = { mimetype: file.type || 'application/octet-stream', size: file.size };
  try {
    if (/^image\//.test(file.type)) {
      const bmp = await createImageBitmap(file);
      info.w = bmp.width;
      info.h = bmp.height;
      bmp.close();
    } else if (/^(audio|video)\//.test(file.type)) {
      const url = URL.createObjectURL(file);
      const el = document.createElement(file.type.startsWith('video/') ? 'video' : 'audio');
      el.preload = 'metadata';
      await new Promise((resolve) => {
        el.onloadedmetadata = el.onerror = () => resolve();
        setTimeout(resolve, 4000);
        el.src = url;
      });
      if (Number.isFinite(el.duration)) info.duration = Math.round(el.duration * 1000);
      if (el.videoWidth) { info.w = el.videoWidth; info.h = el.videoHeight; }
      URL.revokeObjectURL(url);
    }
  } catch { /* no extra info */ }
  return info;
}

/**
 * Uploads a file into a room and sends it as a message. Encrypted rooms: encrypted first.
 * extra: more content (voice messages). onProgress(0..1).
 */
export async function sendFile(client, roomId, file, { extra = {}, onProgress = () => {}, name = file.name } = {}) {
  const room = client.getRoom(roomId);
  const encrypted = Boolean(room?.hasEncryptionStateEvent());
  const info = { ...(await describe(file)), ...(extra.info ?? {}) };
  const content = { msgtype: extra.msgtype ?? msgtypeOf(file), body: name, filename: name, info };
  for (const [k, v] of Object.entries(extra)) if (k !== 'info' && k !== 'msgtype') content[k] = v;

  const plain = await file.arrayBuffer();
  let upload = new Blob([plain], { type: file.type || 'application/octet-stream' });
  let fileInfo = null;
  if (encrypted) {
    const sealed = await encryptAttachment(plain);
    upload = new Blob([sealed.data], { type: 'application/octet-stream' });
    fileInfo = sealed.info;
  }
  const res = await client.uploadContent(upload, {
    name: encrypted ? undefined : name, // an encrypted upload tells the server nothing about the file
    type: upload.type,
    includeFilename: !encrypted,
    progressHandler: ({ loaded, total }) => onProgress(total ? loaded / total : 0),
  });
  if (encrypted) content.file = { ...fileInfo, url: res.content_uri };
  else content.url = res.content_uri;
  return client.sendMessage(roomId, content);
}

// ---------- the page's cache of downloaded files ----------
// mxc -> { promise (the decrypted Blob), url (blob: for <img>/<video>/the player), size }.
// Kept for the page's life, so switching rooms or sections does not download a picture again;
// the oldest go when it holds more than CACHE_BYTES (never the one the player is playing).
const CACHE_BYTES = 300 * 1024 * 1024;
const cache = new Map();

function trim(keep) {
  let total = 0;
  for (const e of cache.values()) total += e.size;
  for (const [mxc, e] of cache) {
    if (total <= CACHE_BYTES) break;
    if (e === keep || (e.url && e.url === keep?.playing)) continue;
    total -= e.size;
    if (e.url) URL.revokeObjectURL(e.url);
    cache.delete(mxc);
  }
}

const mxcOf = (content) => {
  const mxc = content?.file?.url ?? content?.url;
  return typeof mxc === 'string' && mxc.startsWith('mxc://') ? mxc : null;
};

/** The file of a message (downloaded and, in encrypted rooms, decrypted once per page). */
export function mediaBlob(client, content, playing = null) {
  const mxc = mxcOf(content);
  if (!mxc) return Promise.reject(new Error('no file in the message'));
  let entry = cache.get(mxc);
  if (entry) {
    cache.delete(mxc); // the newest again
    cache.set(mxc, entry);
    return entry.promise;
  }
  entry = { url: null, size: 0 };
  entry.promise = (async () => {
    let data = await fetchMedia(client, mxc);
    if (content.file) data = await decryptAttachment(data, content.file);
    entry.size = data.byteLength;
    trim({ ...entry, playing });
    return new Blob([data], { type: safeType(content.info?.mimetype) });
  })();
  entry.promise.catch(() => { if (cache.get(mxc) === entry) cache.delete(mxc); });
  cache.set(mxc, entry);
  return entry.promise;
}

/** A blob: URL for showing / playing the file of a message. */
export async function mediaUrl(client, content, playing = null) {
  const blob = await mediaBlob(client, content, playing);
  const entry = cache.get(mxcOf(content));
  if (!entry) return URL.createObjectURL(blob); // dropped from the cache meanwhile
  entry.url ??= URL.createObjectURL(blob);
  return entry.url;
}

/** Saves the file of a message to the computer (always as a download, never opened in the page). */
export async function saveMedia(client, content, name) {
  const blob = await mediaBlob(client, content);
  const url = URL.createObjectURL(new Blob([blob], { type: 'application/octet-stream' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}
