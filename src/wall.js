/* Kitchen wall: a family's phone sends its set to their wall display.
 *
 *   POST   /api/wall/pairings   the wall asks for a pairing: a 6-character code (15 minutes,
 *                               single use) and a wall token. No auth; limited per connection.
 *   POST   /api/wall/claim      the phone enters the code and gets a phone token
 *   PUT    /api/wall/set        the phone sends the resolved set (phone token)
 *   GET    /api/wall/set        the wall reads it (wall token); ETag / If-None-Match gives 304
 *   DELETE /api/wall/pairing    either side disconnects (either token); the set is deleted
 *
 * Only SHA-256 hashes of codes and tokens are stored. Tokens travel only in the Authorization
 * header, never in a URL. No CORS headers: the phone page is same-origin and the wall calls
 * server to server, so other sites cannot read these responses or send JSON here.
 */
import { base64url } from './token.js';

export const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // no 0/O, 1/I/L
export const CODE_LENGTH = 6;
export const CODE_MINUTES = 15;
export const MAX_BODY = 64 * 1024;
export const MAX_ITEMS = 100;
export const MAX_TEXT = 160;
export const MAX_CATEGORY = 40;
const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const KEY = /^(?:[0-9]{1,9}|o-[\x21-\x7e]{1,78})$/;
const NO_MATCH = "That code didn't match. Check the code on the wall and try again.";
const encoder = new TextEncoder();

function randomCode() {
  const out = [];
  // Rejection sampling keeps every character equally likely: 248 = 31 * 8.
  while (out.length < CODE_LENGTH) {
    for (const byte of crypto.getRandomValues(new Uint8Array(16))) {
      if (byte < 248 && out.length < CODE_LENGTH) out.push(CODE_ALPHABET[byte % CODE_ALPHABET.length]);
    }
  }
  return out.join('');
}

function randomToken() {
  return base64url(crypto.getRandomValues(new Uint8Array(32)));
}

async function sha256(text) {
  return base64url(await crypto.subtle.digest('SHA-256', encoder.encode(text)));
}

/* "abc 234" → "ABC234". Anything that cannot be a code comes back as null. */
export function normalizeCode(text) {
  if (typeof text !== 'string' || text.length > 32) return null;
  const code = text.replace(/[\s-]+/g, '').toUpperCase();
  if (code.length !== CODE_LENGTH || [...code].some((char) => !CODE_ALPHABET.includes(char))) return null;
  return code;
}

function bearer(request) {
  const match = /^Bearer ([A-Za-z0-9_-]+)$/.exec(request.headers.get('Authorization') || '');
  return match && TOKEN.test(match[1]) ? match[1] : null;
}

/* Reads at most MAX_BODY bytes, refusing larger bodies before parsing. null = too large. */
async function readLimited(request) {
  const declared = Number(request.headers.get('Content-Length'));
  if (declared > MAX_BODY) return null;
  if (!request.body) return '';
  const reader = request.body.getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BODY) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

/* JSON body from a same-origin page or a server. Returns {ok, value} or {ok: false, response}. */
async function jsonBody(request, json) {
  if (!(request.headers.get('Content-Type') || '').includes('application/json')) {
    return { ok: false, response: json({ error: 'Send JSON.' }, 415) };
  }
  const text = await readLimited(request);
  if (text === null) return { ok: false, response: json({ error: 'That is too much to send at once.' }, 413) };
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch (_) {
    return { ok: false, response: json({ error: 'Send JSON.' }, 400) };
  }
}

function clip(value, max) {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, max) : '';
}

/* The set the phone sends, checked and normalized. Returns {ok, value} or {ok: false, reason}. */
export function checkSet(body) {
  if (!body || typeof body !== 'object' || body.version !== 1) return { ok: false, reason: 'Send {"version": 1, "items": [...]}.' };
  const { items } = body;
  if (!Array.isArray(items) || items.length < 1 || items.length > MAX_ITEMS) {
    return { ok: false, reason: `Send between 1 and ${MAX_ITEMS} affirmations.` };
  }
  const seen = new Set();
  const clean = [];
  for (const item of items) {
    if (!item || typeof item !== 'object') return { ok: false, reason: 'Each affirmation needs a key, category, challenge and response.' };
    const key = typeof item.key === 'string' ? item.key : '';
    if (!KEY.test(key)) return { ok: false, reason: 'Each key is a pool number or an "o-" id.' };
    if (seen.has(key)) return { ok: false, reason: 'Each affirmation can be in the set once.' };
    seen.add(key);
    const category = clip(item.category, Infinity);
    if (!category || category.length > MAX_CATEGORY) return { ok: false, reason: `Each category is 1 to ${MAX_CATEGORY} characters.` };
    const challenge = clip(item.challenge, MAX_TEXT);
    const response = clip(item.response, MAX_TEXT);
    if (!challenge || !response) return { ok: false, reason: 'Each affirmation needs both halves.' };
    clean.push({ key, category, challenge, response });
  }
  return { ok: true, value: { version: 1, items: clean } };
}

function noContent() {
  return new Response(null, { status: 204, headers: { 'Cache-Control': 'no-store' } });
}

function unauthorized(json) {
  return json({ error: 'This wall connection has ended. Connect the wall again with a new code.' }, 401, { 'WWW-Authenticate': 'Bearer' });
}

async function createPairing(request, env, now, { json, overLimit }) {
  if (await overLimit(env, 'wallPair', request, now)) {
    return json({ error: 'Lots of wall codes from here this hour. Try again later.' }, 429);
  }
  const id = crypto.randomUUID();
  const wallToken = randomToken();
  const expires = new Date(now + CODE_MINUTES * 60 * 1000).toISOString();
  const stamp = new Date(now).toISOString();
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const code = randomCode();
    const codeHash = await sha256(code);
    // A code left over from an expired, unclaimed pairing can be handed out again.
    await env.DB.prepare('DELETE FROM wall_pairings WHERE code_hash = ?1 AND phone_token_hash IS NULL AND code_expires_at <= ?2')
      .bind(codeHash, stamp).run();
    try {
      await env.DB.prepare(
        'INSERT INTO wall_pairings (id, code_hash, code_expires_at, wall_token_hash, created_at) VALUES (?1, ?2, ?3, ?4, ?5)',
      ).bind(id, codeHash, expires, await sha256(wallToken), stamp).run();
    } catch (error) {
      if (/UNIQUE/i.test(String(error && error.message))) continue;
      throw error;
    }
    return json({ pairing_id: id, code, expires_at: expires, wall_token: wallToken }, 201);
  }
  return json({ error: 'Could not make a code. Try again.' }, 503);
}

async function claim(request, env, now, { json, overLimit }) {
  const body = await jsonBody(request, json);
  if (!body.ok) return body.response;
  if (await overLimit(env, 'wallClaim', request, now)) {
    return json({ error: 'Too many tries from here. Wait a while, then try again.' }, 429);
  }
  const code = normalizeCode(body.value && body.value.code);
  if (!code) return json({ error: NO_MATCH }, 404);
  const phoneToken = randomToken();
  // One statement, so a code can be claimed once even when two phones try at the same moment.
  const row = await env.DB.prepare(
    'UPDATE wall_pairings SET phone_token_hash = ?1, code_hash = NULL, claimed_at = ?2 '
    + 'WHERE code_hash = ?3 AND phone_token_hash IS NULL AND code_expires_at > ?2 RETURNING id',
  ).bind(await sha256(phoneToken), new Date(now).toISOString(), await sha256(code)).first();
  if (!row) return json({ error: NO_MATCH }, 404);
  return json({ pairing_id: row.id, phone_token: phoneToken });
}

async function putSet(request, env, now, { json, overLimit }) {
  const token = bearer(request);
  if (!token) return unauthorized(json);
  const body = await jsonBody(request, json);
  if (!body.ok) return body.response;
  if (await overLimit(env, 'wallSet', request, now)) {
    return json({ error: 'Lots of updates from here this hour. Try again later.' }, 429);
  }
  const checked = checkSet(body.value);
  if (!checked.ok) return json({ error: checked.reason }, 400);
  const result = await env.DB.prepare('UPDATE wall_pairings SET set_json = ?1, updated_at = ?2 WHERE phone_token_hash = ?3')
    .bind(JSON.stringify(checked.value), new Date(now).toISOString(), await sha256(token)).run();
  if (!result.meta.changes) return unauthorized(json);
  return noContent();
}

function etagFor(row) {
  return `"${row.phone_token_hash ? 'c' : 'w'}-${row.updated_at || 'none'}"`;
}

async function getSet(request, env, { json }) {
  const token = bearer(request);
  if (!token) return unauthorized(json);
  const row = await env.DB.prepare('SELECT id, phone_token_hash, set_json, updated_at FROM wall_pairings WHERE wall_token_hash = ?1')
    .bind(await sha256(token)).first();
  if (!row) return unauthorized(json);
  const etag = etagFor(row);
  const asked = (request.headers.get('If-None-Match') || '').split(',').map((tag) => tag.trim().replace(/^W\//, ''));
  if (asked.includes(etag)) return new Response(null, { status: 304, headers: { ETag: etag, 'Cache-Control': 'no-store' } });
  return json({
    pairing_id: row.id,
    connected: Boolean(row.phone_token_hash),
    updated_at: row.updated_at || null,
    set: row.set_json ? JSON.parse(row.set_json) : null,
  }, 200, { ETag: etag });
}

async function deletePairing(request, env, { json }) {
  const token = bearer(request);
  if (!token) return unauthorized(json);
  const hash = await sha256(token);
  const result = await env.DB.prepare('DELETE FROM wall_pairings WHERE wall_token_hash = ?1 OR phone_token_hash = ?1').bind(hash).run();
  if (!result.meta.changes) return unauthorized(json);
  return noContent();
}

/* Returns a Response for /api/wall/* paths, or null when the path is not a wall route. */
export function wallRoute(request, env, path, now, helpers) {
  const method = request.method;
  if (path === '/api/wall/pairings' && method === 'POST') return createPairing(request, env, now, helpers);
  if (path === '/api/wall/claim' && method === 'POST') return claim(request, env, now, helpers);
  if (path === '/api/wall/set' && method === 'PUT') return putSet(request, env, now, helpers);
  if (path === '/api/wall/set' && method === 'GET') return getSet(request, env, helpers);
  if (path === '/api/wall/pairing' && method === 'DELETE') return deletePairing(request, env, helpers);
  if (path.startsWith('/api/wall/')) return helpers.json({ error: 'Not found.' }, 404);
  return null;
}

/* Daily: forget pairings whose code expired before anyone claimed it. */
export async function purgeWall(env, now) {
  await env.DB.prepare('DELETE FROM wall_pairings WHERE phone_token_hash IS NULL AND code_expires_at < ?1')
    .bind(new Date(now).toISOString()).run();
}
