import { ignoreError } from './catch-log.js';
// lib/http-json.js
// Bounded body readers for upstream HTTP responses (#1125, #1156).

const DEFAULT_MAX_BYTES = 2 * 1024 * 1024;

/**
 * Reads the response body into a Buffer while enforcing a hard byte limit, so a
 * hostile or broken upstream cannot exhaust memory. Returns null when the
 * response exposes no readable stream, so callers keep their json()/text() path.
 *
 * @param {Response} res
 * @param {number} maxBytes
 * @returns {Promise<Buffer|null>}
 */
async function readBodyLimited(res, maxBytes) {
  const declared = Number(res.headers && typeof res.headers.get === 'function' ? res.headers.get('content-length') : 0);
  if (Number.isFinite(declared) && declared > maxBytes) {
    try { await res.body?.cancel?.(); } catch (err) { ignoreError('http-json.js: response stream cleanup', err); }
    throw new Error('upstream response too large');
  }
  if (!res.body || typeof res.body.getReader !== 'function') return null;
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > maxBytes) {
      try { await reader.cancel(); } catch (err) { ignoreError('http-json.js: response stream cleanup', err); }
      throw new Error('upstream response too large');
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks);
}

/**
 * Reads a JSON body while enforcing a hard byte limit. Throws when the limit is
 * exceeded.
 *
 * @param {Response} res
 * @param {number} [maxBytes]
 * @returns {Promise<any>}
 */
export async function readJsonLimited(res, maxBytes = DEFAULT_MAX_BYTES) {
  if (!res) throw new Error('upstream response missing');
  const buf = await readBodyLimited(res, maxBytes);
  if (buf !== null) return JSON.parse(buf.toString('utf8'));
  if (typeof res.json === 'function') return res.json();
  const text = await res.text();
  if (Buffer.byteLength(text) > maxBytes) throw new Error('upstream response too large');
  return JSON.parse(text);
}

/**
 * Reads a text body while enforcing a hard byte limit. Used for upstream bodies
 * that are not JSON (vault-sync WebDAV/S3 payloads).
 *
 * @param {Response} res
 * @param {number} [maxBytes]
 * @returns {Promise<string>}
 */
export async function readTextLimited(res, maxBytes = DEFAULT_MAX_BYTES) {
  if (!res) throw new Error('upstream response missing');
  const buf = await readBodyLimited(res, maxBytes);
  if (buf !== null) return buf.toString('utf8');
  const text = await res.text();
  if (Buffer.byteLength(text) > maxBytes) throw new Error('upstream response too large');
  return text;
}
