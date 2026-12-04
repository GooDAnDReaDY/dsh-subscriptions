// lib/http-json.js
// Bounded JSON reader for upstream HTTP responses (#1125).

const DEFAULT_MAX_BYTES = 2 * 1024 * 1024;

/**
 * Reads a JSON body while enforcing a hard byte limit, so a hostile or broken
 * upstream cannot exhaust memory. Throws when the limit is exceeded.
 *
 * @param {Response} res
 * @param {number} [maxBytes]
 * @returns {Promise<any>}
 */
export async function readJsonLimited(res, maxBytes = DEFAULT_MAX_BYTES) {
  if (!res) throw new Error('upstream response missing');
  const declared = Number(res.headers && typeof res.headers.get === 'function' ? res.headers.get('content-length') : 0);
  if (Number.isFinite(declared) && declared > maxBytes) {
    try { await res.body?.cancel?.(); } catch (err) { void err; }
    throw new Error('upstream response too large');
  }
  if (!res.body || typeof res.body.getReader !== 'function') {
    if (typeof res.json === 'function') return res.json();
    const text = await res.text();
    if (Buffer.byteLength(text) > maxBytes) throw new Error('upstream response too large');
    return JSON.parse(text);
  }
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > maxBytes) {
      try { await reader.cancel(); } catch (err) { void err; }
      throw new Error('upstream response too large');
    }
    chunks.push(Buffer.from(value));
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}
