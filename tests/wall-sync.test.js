'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createStore, KEY } = require('../public/js/store.js');
const { createWallSync, MESSAGES, DEBOUNCE_MS } = require('../public/js/wall.js');

const POOL = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'public', 'pool.json'), 'utf8'));
const TOKEN = 'T'.repeat(43);

function memoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => map.set(key, String(value)),
    dump: (key) => JSON.parse(map.get(key)),
  };
}

function make(storage = memoryStorage()) {
  let n = 0;
  return createStore({ storage: () => storage, fetchPool: async () => POOL, uuid: () => `id-${(n += 1)}` });
}

/* A fake server and clock: records requests, answers with `reply`, and runs timers on demand. */
function harness(store, reply = () => new Response(null, { status: 204 })) {
  const requests = [];
  const timers = new Map();
  let next = 1;
  const updates = [];
  const sync = createWallSync({
    store,
    fetch: async (url, init) => {
      requests.push({ url, method: init.method, headers: init.headers, body: init.body ? JSON.parse(init.body) : undefined });
      return reply(url, init);
    },
    wait: (fn, ms) => { const id = next; next += 1; timers.set(id, { fn, ms }); return id; },
    cancel: (id) => timers.delete(id),
    now: () => new Date('2026-12-12T19:30:00Z'),
    onUpdate: (status) => updates.push(status),
  });
  const flush = async () => {
    for (const [id, timer] of [...timers]) { timers.delete(id); timer.fn(); }
    await new Promise((resolve) => setImmediate(resolve));
  };
  return { sync, requests, timers, updates, flush };
}

test('wallSet: rotation order oldest first, simpler wording where chosen, own affirmations included, keys as strings', async () => {
  // protects=contract 3 item shape and order; fails_when=order differs from the rotation, simple wording is ignored, own items are missing, or keys are numbers; no_claim=how the wall lays them out
  const store = make();
  await store.load();
  store.setRotation([3, 1]);
  store.setSimple(3, true);
  const { added } = store.addOwn({ challenge: 'When I feel left out,', response: 'I know my family loves me.' });
  assert.deepEqual(store.wallSet(), {
    version: 1,
    items: [
      { key: '3', category: 'Confidence', challenge: 'I can', response: 'do it.' },
      { key: '1', category: 'Confidence', challenge: 'I can do', response: 'hard things.' },
      { key: added.id, category: 'Our Own', challenge: 'When I feel left out,', response: 'I know my family loves me.' },
    ],
  });
});

test('wallSet: past 100 affirmations the newest 100 are sent', async () => {
  // protects=the server's 100-item limit never rejects a big family set; fails_when=more than 100 go or the oldest are kept; no_claim=what the wall does with 100
  const store = make();
  await store.load();
  for (let i = 0; i < 110; i += 1) store.addOwn({ challenge: `Line ${i}`, response: 'yes.' });
  assert.equal((await store.load()).rotation.length, 113);
  const items = store.wallSet().items;
  assert.equal(items.length, 100);
  assert.equal(items[0].challenge, 'Line 10');
  assert.equal(items.at(-1).challenge, 'Line 109');
});

test('wall token: kept across reloads, left out of exportSet, and forgotten on disconnect', async () => {
  // protects=the phone stays connected after a reload and the device link never carries the token; fails_when=the token is lost on reload, appears in exportSet, or survives forgetWall; no_claim=browser storage encryption
  const storage = memoryStorage();
  const store = make(storage);
  await store.load();
  assert.deepEqual(store.wall(), { paired: false, lost: false });
  store.connectWall('pair-1', TOKEN);
  const again = make(storage);
  await again.load();
  assert.equal(again.wallToken(), TOKEN);
  assert.equal(again.wall().pairing, 'pair-1');
  assert.ok(!JSON.stringify(again.exportSet()).includes(TOKEN));
  again.importSet({ v: 1, rotation: [2], own: [], simple: [] });
  assert.equal(again.wallToken(), TOKEN, 'importing a set keeps the wall connection');
  again.forgetWall({ lost: true });
  assert.equal(again.wallToken(), null);
  assert.deepEqual(again.wall(), { paired: false, lost: true });
  assert.deepEqual(storage.dump(KEY).wall, { lost: true });
});

test('wall in storage: older saves without it load, and malformed values are dropped', async () => {
  // protects=existing families keep their set after the update; fails_when=a v1 save without `wall` is discarded or a bad `wall` breaks load; no_claim=saves from a future version
  const old = { version: 1, rotation: [4, 5], own: [], simple: [], hearted: [], prefs: {}, device: 'dev-1' };
  const store = make(memoryStorage({ [KEY]: JSON.stringify(old) }));
  assert.deepEqual((await store.load()).rotation, [4, 5]);
  assert.equal(store.wall().paired, false);
  const bad = make(memoryStorage({ [KEY]: JSON.stringify({ ...old, wall: { pairing: 3, token: TOKEN } }) }));
  assert.deepEqual((await bad.load()).rotation, [4, 5]);
  assert.equal(bad.wallToken(), null);
});

test('pending: true after a change to rotation, own text or simpler words; false once that set is sent', async () => {
  // protects=only real changes reach the wall; fails_when=an unchanged set reads as pending or a change does not; no_claim=hash collisions (FNV-1a plus length)
  const store = make();
  await store.load();
  store.connectWall('pair-1', TOKEN);
  assert.equal(store.wall().pending, true, 'never sent');
  store.markWallSent(store.wallSet(), '2026-12-12T19:00:00.000Z');
  assert.equal(store.wall().pending, false);
  assert.equal(store.wall().sentAt, '2026-12-12T19:00:00.000Z');
  store.markShared('nothing');
  assert.equal(store.wall().pending, false, 'hearts and shares do not count');
  store.setSimple(3, true);
  store.setRotation([3, 1]);
  assert.equal(store.wall().pending, true);
  store.markWallSent(store.wallSet(), 'later');
  const { added } = store.addOwn({ challenge: 'A', response: 'b' });
  store.markWallSent(store.wallSet(), 'later');
  store.updateOwn(added.id, { challenge: 'A', response: 'c' });
  assert.equal(store.wall().pending, true);
});

test('sync: claim sends the set at once with the phone token, then a change sends again after 2 s', async () => {
  // protects=pair then push flow; fails_when=the claim body is wrong, the first set waits, the token is missing from the header or present in the URL, or a change is not debounced; no_claim=real network timing
  const store = make();
  await store.load();
  const { sync, requests, timers, flush } = harness(store, (url) => (url === '/api/wall/claim'
    ? Response.json({ pairing_id: 'pair-1', phone_token: TOKEN })
    : new Response(null, { status: 204 })));
  assert.deepEqual(await sync.claim(' abc 234 '), { ok: true });
  assert.deepEqual(requests[0], { url: '/api/wall/claim', method: 'POST', headers: { 'Content-Type': 'application/json' }, body: { code: 'ABC234' } });
  assert.equal(requests[1].method, 'PUT');
  assert.equal(requests[1].url, '/api/wall/set');
  assert.equal(requests[1].headers.Authorization, `Bearer ${TOKEN}`);
  assert.deepEqual(requests[1].body, store.wallSet());
  assert.ok(requests.every((request) => !request.url.includes(TOKEN)));
  assert.equal(sync.status().sentAt, '2026-12-12T19:30:00.000Z');

  sync.schedule();
  assert.equal(timers.size, 0, 'nothing changed, nothing scheduled');
  store.setRotation([1, 2]);
  sync.schedule();
  store.setRotation([1]);
  sync.schedule();
  assert.equal(timers.size, 1, 'two quick changes, one send');
  assert.equal([...timers.values()][0].ms, DEBOUNCE_MS);
  await flush();
  assert.equal(requests.length, 3);
  assert.deepEqual(requests[2].body.items.map((item) => item.key), ['1']);
});

test('sync: a wrong code says so plainly and stores nothing; a short code never reaches the server', async () => {
  // protects=interface copy for a bad code; fails_when=the message differs or a token is stored; no_claim=server rate limits (Worker tests cover them)
  const store = make();
  await store.load();
  const { sync, requests } = harness(store, () => Response.json({ error: 'x' }, { status: 404 }));
  assert.deepEqual(await sync.claim('abc'), { ok: false, message: MESSAGES.shortCode });
  assert.equal(requests.length, 0);
  assert.deepEqual(await sync.claim('ABC234'), { ok: false, message: "That code didn't match. Check the code on the wall and try again." });
  assert.equal(store.wallToken(), null);
});

test('sync: a failed send leaves a quiet note and retries on the next change; 401 forgets the token and asks to reconnect', async () => {
  // protects=failures never block the app and a revoked wall is noticed; fails_when=a failure throws, retries on its own, or a 401 keeps the token; no_claim=offline detection in browsers
  const store = make();
  await store.load();
  store.connectWall('pair-1', TOKEN);
  let answer = 'down';
  const { sync, requests, timers, flush } = harness(store, () => {
    if (answer === 'down') throw new TypeError('Failed to fetch');
    return new Response(null, { status: answer });
  });
  assert.equal(await sync.send(), false);
  assert.equal(sync.status().note, MESSAGES.notSent);
  assert.equal(sync.status().pending, true);
  assert.equal(timers.size, 0, 'no retry loop');

  answer = 204;
  store.setRotation([2]);
  sync.schedule();
  await flush();
  assert.equal(sync.status().note, '');
  assert.equal(sync.status().pending, false);

  answer = 401;
  store.setRotation([2, 3]);
  sync.schedule();
  await flush();
  assert.equal(store.wallToken(), null);
  assert.equal(sync.status().lost, true);
  assert.equal(sync.status().note, MESSAGES.lost);
  store.setRotation([3]);
  sync.schedule();
  assert.equal(timers.size, 0, 'no token, no sends');
  assert.equal(requests.length, 3);
});

test('sync: an empty rotation is not sent', async () => {
  // protects=the server never gets a 0-item set (contract needs 1-100); fails_when=a PUT goes out with no items; no_claim=what the wall shows meanwhile
  const store = make();
  await store.load();
  store.connectWall('pair-1', TOKEN);
  store.setRotation([]);
  const { sync, requests } = harness(store);
  assert.equal(await sync.send({ force: true }), false);
  assert.equal(requests.length, 0);
  assert.equal(sync.status().note, MESSAGES.empty);
});

test('sync: stop showing deletes the pairing with the token, then forgets it; offline keeps it so the family can retry', async () => {
  // protects=contract 5 from the phone; fails_when=the token is forgotten before the server deletes, or kept after; no_claim=the wall's own disconnect
  const store = make();
  await store.load();
  store.connectWall('pair-1', TOKEN);
  let online = false;
  const { sync, requests } = harness(store, () => {
    if (!online) throw new TypeError('Failed to fetch');
    return new Response(null, { status: 204 });
  });
  assert.equal((await sync.disconnect()).ok, false);
  assert.equal(store.wallToken(), TOKEN);
  online = true;
  assert.deepEqual(await sync.disconnect(), { ok: true });
  assert.equal(requests.at(-1).method, 'DELETE');
  assert.equal(requests.at(-1).url, '/api/wall/pairing');
  assert.equal(requests.at(-1).headers.Authorization, `Bearer ${TOKEN}`);
  assert.equal(store.wallToken(), null);
  assert.deepEqual(store.wall(), { paired: false, lost: false });
});
