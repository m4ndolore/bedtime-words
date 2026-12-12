import test from 'node:test';
import assert from 'node:assert/strict';
import { route, purge } from '../src/worker.js';
import { CODE_ALPHABET, normalizeCode, checkSet } from '../src/wall.js';
import { fakeEnv, fakeCtx } from './fakes.mjs';

const ORIGIN = 'https://affirmations.example.test';
const NOW = Date.parse('2026-12-12T12:00:00Z');
const MINUTE = 60 * 1000;

function request(method, path, { body, token, ip = '203.0.113.5', headers = {} } = {}) {
  const init = { method, headers: { 'CF-Connecting-IP': ip, ...headers } };
  if (token) init.headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) {
    init.body = typeof body === 'string' ? body : JSON.stringify(body);
    init.headers['Content-Type'] = init.headers['Content-Type'] || 'application/json';
  }
  return new Request(`${ORIGIN}${path}`, init);
}

async function call(env, req, now = NOW) {
  const ctx = fakeCtx();
  const response = await route(req, env, ctx, now);
  await ctx.settle();
  return response;
}

async function pair(env, now = NOW) {
  const response = await call(env, request('POST', '/api/wall/pairings'), now);
  assert.equal(response.status, 201);
  return response.json();
}

async function claimed(env) {
  const wall = await pair(env);
  const response = await call(env, request('POST', '/api/wall/claim', { body: { code: wall.code.toLowerCase() } }));
  assert.equal(response.status, 200);
  return { wall, phone: await response.json() };
}

const SET = {
  version: 1,
  items: [
    { key: '1', category: 'Confidence', challenge: 'I can do', response: 'hard things.' },
    { key: 'o-abc', category: 'Our Own', challenge: 'When I feel left out,', response: 'I know my family loves me.' },
  ],
};

test('wall pairing: create returns a 6-character code, a 15-minute expiry and a 32-byte token; only hashes are stored', async () => {
  // protects=contract 1 shape and hash-only storage; fails_when=the code uses ambiguous characters, the expiry is not 15 minutes, the token is not 43 base64url chars, or the code/token appears in D1; no_claim=randomness quality of crypto.getRandomValues
  const env = fakeEnv();
  const wall = await pair(env);
  assert.match(wall.pairing_id, /^[0-9a-f-]{36}$/);
  assert.equal(wall.code.length, 6);
  assert.ok([...wall.code].every((char) => CODE_ALPHABET.includes(char)));
  assert.doesNotMatch(CODE_ALPHABET, /[0O1IL]/);
  assert.equal(Date.parse(wall.expires_at) - NOW, 15 * MINUTE);
  assert.match(wall.wall_token, /^[A-Za-z0-9_-]{43}$/);
  const dump = JSON.stringify(env.DB.raw.prepare('SELECT * FROM wall_pairings').all());
  assert.ok(!dump.includes(wall.code), 'code is not stored');
  assert.ok(!dump.includes(wall.wall_token), 'token is not stored');
});

test('wall pairing: the 11th pairing in an hour from one connection is refused', async () => {
  // protects=the unauthenticated create route cannot fill D1; fails_when=the 11th returns 201 or a different IP is blocked; no_claim=IP rotation
  const env = fakeEnv();
  for (let i = 0; i < 10; i += 1) await pair(env);
  assert.equal((await call(env, request('POST', '/api/wall/pairings'))).status, 429);
  assert.equal((await call(env, request('POST', '/api/wall/pairings', { ip: '198.51.100.9' }))).status, 201);
});

test('wall claim: case and spaces do not matter, the code works once, and a wrong or expired code is 404 with a plain message', async () => {
  // protects=contract 2; fails_when=a lower-case spaced code fails, a code claims twice, or an expired code claims; no_claim=the phone UI copy (e2e covers it)
  const env = fakeEnv();
  const wall = await pair(env);
  const spaced = `${wall.code.slice(0, 3).toLowerCase()} ${wall.code.slice(3)}`;
  const first = await call(env, request('POST', '/api/wall/claim', { body: { code: spaced } }));
  assert.equal(first.status, 200);
  const phone = await first.json();
  assert.equal(phone.pairing_id, wall.pairing_id);
  assert.match(phone.phone_token, /^[A-Za-z0-9_-]{43}$/);
  assert.notEqual(phone.phone_token, wall.wall_token);

  const again = await call(env, request('POST', '/api/wall/claim', { body: { code: wall.code } }));
  assert.equal(again.status, 404);
  assert.equal((await again.json()).error, "That code didn't match. Check the code on the wall and try again.");

  const late = await pair(env);
  assert.equal((await call(env, request('POST', '/api/wall/claim', { body: { code: late.code } }), NOW + 15 * MINUTE)).status, 404);
  assert.equal((await call(env, request('POST', '/api/wall/claim', { body: { code: 'nope' } }))).status, 404);
});

test('wall claim: 21 tries in an hour from one connection are refused, so codes cannot be guessed quickly', async () => {
  // protects=brute force of the 31^6 code space; fails_when=the 21st try is answered 404 instead of 429; no_claim=distributed guessing from many IPs (expiry and code space bound that)
  const env = fakeEnv();
  for (let i = 0; i < 20; i += 1) {
    assert.equal((await call(env, request('POST', '/api/wall/claim', { body: { code: 'ABCDEF' } }))).status, 404);
  }
  assert.equal((await call(env, request('POST', '/api/wall/claim', { body: { code: 'ABCDEF' } }))).status, 429);
});

test('wall set: the phone puts, the wall gets the same set; ETag makes the next poll a 304', async () => {
  // protects=contracts 3 and 4; fails_when=the wall sees a different set, connected is wrong, or an unchanged poll returns a body; no_claim=Cloudflare edge caching (no-store is asserted instead)
  const env = fakeEnv();
  const wall = await pair(env);
  let response = await call(env, request('GET', '/api/wall/set', { token: wall.wall_token }));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { pairing_id: wall.pairing_id, connected: false, updated_at: null, set: null });
  const before = response.headers.get('ETag');

  const claim = await call(env, request('POST', '/api/wall/claim', { body: { code: wall.code } }));
  const phone = await claim.json();
  response = await call(env, request('GET', '/api/wall/set', { token: wall.wall_token, headers: { 'If-None-Match': before } }));
  assert.equal(response.status, 200, 'claiming changes the ETag');
  assert.equal((await response.json()).connected, true);

  response = await call(env, request('PUT', '/api/wall/set', { token: phone.phone_token, body: SET }), NOW + MINUTE);
  assert.equal(response.status, 204);
  assert.equal(response.headers.get('Cache-Control'), 'no-store');

  response = await call(env, request('GET', '/api/wall/set', { token: wall.wall_token }));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('Cache-Control'), 'no-store');
  const etag = response.headers.get('ETag');
  assert.deepEqual(await response.json(), {
    pairing_id: wall.pairing_id, connected: true, updated_at: new Date(NOW + MINUTE).toISOString(), set: SET,
  });

  response = await call(env, request('GET', '/api/wall/set', { token: wall.wall_token, headers: { 'If-None-Match': etag } }));
  assert.equal(response.status, 304);
  assert.equal(await response.text(), '');
  assert.equal(response.headers.get('ETag'), etag);

  await call(env, request('PUT', '/api/wall/set', { token: phone.phone_token, body: { ...SET, items: SET.items.slice(1) } }), NOW + 2 * MINUTE);
  response = await call(env, request('GET', '/api/wall/set', { token: wall.wall_token, headers: { 'If-None-Match': etag } }));
  assert.equal(response.status, 200);
  assert.equal((await response.json()).set.items.length, 1);
});

test('wall set: tokens only open their own side; unknown tokens are 401', async () => {
  // protects=the wall cannot write and the phone cannot read with the other's token; fails_when=a wrong token gets 2xx; no_claim=token theft from the devices
  const env = fakeEnv();
  const { wall, phone } = await claimed(env);
  assert.equal((await call(env, request('PUT', '/api/wall/set', { token: wall.wall_token, body: SET }))).status, 401);
  assert.equal((await call(env, request('GET', '/api/wall/set', { token: phone.phone_token }))).status, 401);
  const stranger = 'A'.repeat(43);
  assert.equal((await call(env, request('GET', '/api/wall/set', { token: stranger }))).status, 401);
  assert.equal((await call(env, request('GET', '/api/wall/set'))).status, 401);
  assert.equal((await call(env, request('GET', '/api/wall/set', { headers: { Authorization: 'Basic abc' } }))).status, 401);
  const response = await call(env, request('PUT', '/api/wall/set', { token: stranger, body: SET }));
  assert.equal(response.status, 401);
  assert.equal(response.headers.get('WWW-Authenticate'), 'Bearer');
});

test('wall set: bad sets are refused with 400 and nothing changes; text is trimmed and capped at 160', async () => {
  // protects=contract 3 validation; fails_when=any bad fixture is stored or long text is stored uncapped; no_claim=wording the wall shows for each error
  const env = fakeEnv();
  const { phone } = await claimed(env);
  const item = SET.items[0];
  const bad = [
    { items: SET.items },
    { version: 2, items: SET.items },
    { version: 1, items: [] },
    { version: 1, items: Array.from({ length: 101 }, (_, i) => ({ ...item, key: String(i + 1) })) },
    { version: 1, items: [item, item] },
    { version: 1, items: [{ ...item, key: 'x-1' }] },
    { version: 1, items: [{ ...item, key: 7 }] },
    { version: 1, items: [{ ...item, category: 'c'.repeat(41) }] },
    { version: 1, items: [{ ...item, challenge: '   ' }] },
    { version: 1, items: [{ ...item, response: 5 }] },
    { version: 1, items: ['nope'] },
  ];
  for (const body of bad) {
    assert.equal((await call(env, request('PUT', '/api/wall/set', { token: phone.phone_token, body }))).status, 400, JSON.stringify(body).slice(0, 80));
  }
  assert.equal(env.DB.raw.prepare('SELECT set_json FROM wall_pairings').get().set_json, null);
  const hundred = Array.from({ length: 100 }, (_, i) => ({ ...item, key: String(i + 1) }));
  assert.equal((await call(env, request('PUT', '/api/wall/set', { token: phone.phone_token, body: { version: 1, items: hundred } }))).status, 204);

  const long = { version: 1, items: [{ key: '1', category: '  Confidence ', challenge: `  ${'a'.repeat(200)}`, response: ' hard   things. ' }] };
  assert.equal((await call(env, request('PUT', '/api/wall/set', { token: phone.phone_token, body: long }))).status, 204);
  const stored = JSON.parse(env.DB.raw.prepare('SELECT set_json FROM wall_pairings').get().set_json);
  assert.equal(stored.items[0].challenge.length, 160);
  assert.equal(stored.items[0].response, 'hard things.');
  assert.equal(stored.items[0].category, 'Confidence');
  assert.deepEqual(checkSet(long).value, stored);
});

test('wall set: bodies over 64 KB and non-JSON requests are refused before parsing', async () => {
  // protects=payload size limit and cross-site form posts; fails_when=a 65 KB body or a text/plain body is accepted; no_claim=Cloudflare's own request size limits
  const env = fakeEnv();
  const { phone } = await claimed(env);
  const big = JSON.stringify({ version: 1, items: [{ key: '1', category: 'C', challenge: 'x'.repeat(70 * 1024), response: 'y' }] });
  assert.equal((await call(env, request('PUT', '/api/wall/set', { token: phone.phone_token, body: big }))).status, 413);
  const streamed = new Request(`${ORIGIN}/api/wall/set`, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${phone.phone_token}`, 'Content-Type': 'application/json' },
    body: new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode(big)); controller.close(); } }),
    duplex: 'half',
  });
  assert.equal((await call(env, streamed)).status, 413, 'no Content-Length still stops at 64 KB');
  const form = request('PUT', '/api/wall/set', { token: phone.phone_token, body: JSON.stringify(SET), headers: { 'Content-Type': 'text/plain' } });
  assert.equal((await call(env, form)).status, 415);
  const claim = request('POST', '/api/wall/claim', { body: '{"code":"ABCDEF"}', headers: { 'Content-Type': 'application/x-www-form-urlencoded' } });
  assert.equal((await call(env, claim)).status, 415);
});

test('wall disconnect: either token deletes the pairing and its set; both tokens stop working', async () => {
  // protects=contract 5 and "stored until they disconnect"; fails_when=the row or set survives, or a token still works afterwards; no_claim=D1 backups
  for (const side of ['wall', 'phone']) {
    const env = fakeEnv();
    const { wall, phone } = await claimed(env);
    await call(env, request('PUT', '/api/wall/set', { token: phone.phone_token, body: SET }));
    const token = side === 'wall' ? wall.wall_token : phone.phone_token;
    assert.equal((await call(env, request('DELETE', '/api/wall/pairing', { token }))).status, 204, side);
    assert.equal(env.DB.raw.prepare('SELECT COUNT(*) AS n FROM wall_pairings').get().n, 0);
    assert.equal((await call(env, request('GET', '/api/wall/set', { token: wall.wall_token }))).status, 401);
    assert.equal((await call(env, request('PUT', '/api/wall/set', { token: phone.phone_token, body: SET }))).status, 401);
    assert.equal((await call(env, request('DELETE', '/api/wall/pairing', { token }))).status, 401);
  }
});

test('wall routes: every response is no-store, has no CORS header, and works with the community switched off', async () => {
  // protects=no caching of family text and no cross-origin reads; fails_when=a wall response lacks no-store or carries Access-Control-Allow-Origin, or COMMUNITY_ENABLED=false hides the wall; no_claim=CDN configuration
  const env = fakeEnv({ COMMUNITY_ENABLED: 'false' });
  const responses = [];
  const create = await call(env, request('POST', '/api/wall/pairings', { headers: { Origin: 'https://evil.example' } }));
  responses.push(create);
  const wall = await create.clone().json();
  responses.push(await call(env, request('POST', '/api/wall/claim', { body: { code: 'ZZZZZZ' } })));
  responses.push(await call(env, request('GET', '/api/wall/set', { token: wall.wall_token })));
  responses.push(await call(env, request('OPTIONS', '/api/wall/set', { headers: { Origin: 'https://evil.example' } })));
  responses.push(await call(env, request('DELETE', '/api/wall/pairing', { token: wall.wall_token })));
  assert.deepEqual(responses.map((response) => response.status), [201, 404, 200, 404, 204]);
  for (const response of responses) {
    assert.equal(response.headers.get('Cache-Control'), 'no-store');
    assert.equal(response.headers.get('Access-Control-Allow-Origin'), null);
  }
});

test('purge: unclaimed pairings go once their code expires; claimed ones stay', async () => {
  // protects=abandoned wall codes do not pile up; fails_when=an unclaimed expired pairing survives or a claimed one is deleted; no_claim=cron scheduling
  const env = fakeEnv();
  await pair(env);
  await claimed(env);
  await purge(env, NOW + 10 * MINUTE);
  assert.equal(env.DB.raw.prepare('SELECT COUNT(*) AS n FROM wall_pairings').get().n, 2);
  await purge(env, NOW + 16 * MINUTE);
  assert.equal(env.DB.raw.prepare('SELECT COUNT(*) AS n FROM wall_pairings').get().n, 1);
  assert.ok(env.DB.raw.prepare('SELECT phone_token_hash FROM wall_pairings').get().phone_token_hash);
});

test('normalizeCode: spaces, dashes and case are ignored; ambiguous characters are not codes', () => {
  // protects=a code read off the wall works however it is typed; fails_when=a valid spelling is refused or 0/O/1/I/L is accepted; no_claim=handwriting recognition
  assert.equal(normalizeCode(' ab c-234 '), 'ABC234');
  assert.equal(normalizeCode('ABC23'), null);
  assert.equal(normalizeCode('ABC2340'), null);
  for (const char of '0O1IL') assert.equal(normalizeCode(`ABC23${char}`), null);
  assert.equal(normalizeCode(123456), null);
});
