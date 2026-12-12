/* Kitchen wall: send this family's set to the wall display they connected with a code.
 * The phone token lives in the store and goes only in the Authorization header. Sending is
 * debounced (2 s) after a change and skipped when the set is the same as the last one sent.
 * A failed send never blocks the app: it leaves a quiet note and tries again on the next change
 * or the next time the app opens. A 401 means the wall ended the connection: the token is
 * forgotten and the family is asked to reconnect.
 */
(function (root) {
  'use strict';

  const DEBOUNCE_MS = 2000;
  const MESSAGES = {
    shortCode: 'Enter the 6 letters and numbers shown on the wall.',
    noMatch: "That code didn't match. Check the code on the wall and try again.",
    tooMany: 'Too many tries from here. Wait a while, then try again.',
    offline: "Couldn't reach the wall. Check the connection and try again.",
    notSent: "Couldn't send to the wall. It will try again after your next change.",
    lost: 'The wall needs reconnecting. Enter the new code shown on the wall.',
    empty: 'The rotation is empty, so the wall keeps the last set it got.',
    stopFailed: "Couldn't reach the wall to stop. Check the connection and try again.",
  };

  function normalizeCode(text) {
    return String(text == null ? '' : text).replace(/[\s-]+/g, '').toUpperCase();
  }

  function createWallSync({ store, fetch, wait = setTimeout, cancel = clearTimeout, now = () => new Date(), onUpdate = () => {} }) {
    let timer = null;
    let inFlight = null;
    let note = '';

    function status() {
      return { ...store.wall(), note, sending: Boolean(inFlight) };
    }

    function update() { onUpdate(status()); }

    function auth(token) { return { Authorization: `Bearer ${token}` }; }

    async function put(token, set) {
      try {
        const response = await fetch('/api/wall/set', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json', ...auth(token) },
          body: JSON.stringify(set),
        });
        if (response.status === 204) {
          store.markWallSent(set, now().toISOString());
          note = '';
          return true;
        }
        if (response.status === 401) {
          store.forgetWall({ lost: true });
          note = MESSAGES.lost;
          return false;
        }
        note = MESSAGES.notSent;
      } catch (_) {
        note = MESSAGES.notSent;
      }
      return false;
    }

    /* Send the set now. force: send even if nothing changed since the last send. */
    async function send({ force = false } = {}) {
      cancel(timer);
      timer = null;
      while (inFlight) await inFlight;
      const token = store.wallToken();
      if (!token) return false;
      let set;
      try {
        set = store.wallSet();
      } catch (_) {
        return false; // the pool has not loaded; the next load schedules a send
      }
      if (!set.items.length) {
        note = MESSAGES.empty;
        update();
        return false;
      }
      if (!force && !store.wall().pending) return true;
      inFlight = put(token, set);
      update();
      const ok = await inFlight;
      inFlight = null;
      update();
      // Something changed while the request was out: send that too.
      if (ok && store.wall().pending) schedule();
      return ok;
    }

    /* After a change or on open: send in a moment if the set differs from what the wall has. */
    function schedule() {
      const wall = store.wall();
      if (!wall.paired || !wall.pending) return;
      cancel(timer);
      timer = wait(() => { timer = null; send(); }, DEBOUNCE_MS);
    }

    async function claim(text) {
      const code = normalizeCode(text);
      if (code.length !== 6) return { ok: false, message: MESSAGES.shortCode };
      let response;
      try {
        response = await fetch('/api/wall/claim', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ code }),
        });
      } catch (_) {
        return { ok: false, message: MESSAGES.offline };
      }
      if (response.status === 404) return { ok: false, message: MESSAGES.noMatch };
      if (response.status === 429) return { ok: false, message: MESSAGES.tooMany };
      if (!response.ok) return { ok: false, message: MESSAGES.offline };
      try {
        const payload = await response.json();
        store.connectWall(payload.pairing_id, payload.phone_token);
      } catch (_) {
        return { ok: false, message: MESSAGES.offline };
      }
      note = '';
      update();
      await send({ force: true });
      return { ok: true };
    }

    /* Stop showing on the wall: delete the pairing on the server, then forget the token. */
    async function disconnect() {
      cancel(timer);
      timer = null;
      while (inFlight) await inFlight;
      const token = store.wallToken();
      if (!token) {
        store.forgetWall();
        update();
        return { ok: true };
      }
      try {
        const response = await fetch('/api/wall/pairing', { method: 'DELETE', headers: auth(token) });
        // 401: the wall already ended it, which is what was asked for.
        if (response.status !== 204 && response.status !== 401) return { ok: false, message: MESSAGES.stopFailed };
      } catch (_) {
        return { ok: false, message: MESSAGES.stopFailed };
      }
      store.forgetWall();
      note = '';
      update();
      return { ok: true };
    }

    return { status, schedule, send, claim, disconnect };
  }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { createWallSync, normalizeCode, MESSAGES, DEBOUNCE_MS };
  } else {
    root.BedtimeWall = createWallSync({
      store: root.BedtimeStore,
      fetch: (...args) => root.fetch(...args),
      onUpdate: (status) => root.dispatchEvent(new CustomEvent('bedtime-wall', { detail: status })),
    });
  }
})(typeof window !== 'undefined' ? window : globalThis);
