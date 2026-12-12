'use strict';

const { test, expect } = require('@playwright/test');

async function tapCard(page) {
  await page.locator('#screen-card .half--challenge').click();
}

/* Tap until the whale shows: one tap reveals the kids' half, the next moves on. */
async function sayAll(page) {
  for (let i = 0; i < 40 && await page.locator('#screen-done').isHidden(); i += 1) await tapCard(page);
  await expect(page.locator('#screen-done')).toBeVisible();
}

test('offline after the first visit: run a session, add, write, remove, undo, reach the whale; reload keeps the set', async ({ page, context }) => {
  // protects=a phone with no signal still runs bedtime and remembers changes; fails_when=the shell is not cached, a change is lost on reload, or undo does not restore; no_claim=iOS Safari service worker behavior (Chromium mobile emulation stands in), sound output
  await page.goto('/');
  await page.evaluate(() => navigator.serviceWorker.ready);
  await page.reload();
  await expect.poll(() => page.evaluate(() => Boolean(navigator.serviceWorker.controller))).toBe(true);

  await context.setOffline(true);
  await page.reload();
  await expect(page.locator('#start-count')).toHaveText('3 affirmations tonight');

  await page.locator('#begin').click();
  await expect(page.locator('#challenge')).toHaveText('I can do');

  await page.locator('#add-more').click();
  await page.locator('#suggestion-add').click();
  await expect(page.locator('#adder-status')).toContainText("Added, and it's next");
  await page.locator('#writer-challenge').fill('When I feel left out,');
  await page.locator('#writer-response').fill('I know my family loves me.');
  await page.locator('#writer-submit').click();
  await expect(page.locator('#adder-status')).toContainText('Added to the rotation');
  await expect(page.locator('#adder-share')).toBeHidden();
  await expect(page.locator('#adder-chips')).not.toContainText('From other families');
  await page.locator('#close-adder').click();

  await page.locator('#remove-current').click();
  await expect(page.locator('#toast-text')).toContainText('Took out "I can do hard things."');
  await page.locator('#toast-undo').click();
  await expect(page.locator('#toast-text')).toHaveText('Put it back.');

  await sayAll(page);
  await expect(page.locator('#done-count')).toHaveText('5 affirmations said');

  await page.reload();
  await expect(page.locator('#start-count')).toHaveText('5 affirmations tonight');
  const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('bedtime-words-v1')));
  expect(saved.own.map((item) => item.response)).toEqual(['I know my family loves me.']);
  expect(saved.rotation).toHaveLength(5);
});

test('blocked storage: the page renders, a session runs, and says it will not remember', async ({ page }) => {
  // protects=private browsing still works for the night; fails_when=the page crashes or hides the warning; no_claim=each browser's real private-mode behavior (a throwing getter stands in)
  await page.addInitScript(() => {
    Object.defineProperty(window, 'localStorage', { get() { throw new DOMException('blocked', 'SecurityError'); } });
  });
  await page.goto('/');
  await expect(page.locator('#start-note')).toHaveText("This browser won't remember your set.");
  await page.locator('#begin').click();
  await sayAll(page);
  await expect(page.locator('#done-count')).toHaveText('3 affirmations said');
});

test('simpler words: one tap switches that affirmation only, and it stays switched after a reload', async ({ page }) => {
  // protects=a family can make one hard affirmation easier without a global setting; fails_when=the block is missing on a built-in card, changes one that has no simpler version, changes the wrong card, or forgets after reload; no_claim=sound, animation timing
  await page.goto('/');
  await page.locator('#begin').click();
  await expect(page.locator('#challenge')).toHaveText('I can do');
  await page.locator('#wording').click();
  await expect(page.locator('#toast-text')).toHaveText('This one is already as simple as it gets.');
  await expect(page.locator('#challenge')).toHaveText('I can do');
  await tapCard(page); await tapCard(page); await tapCard(page); await tapCard(page);
  await expect(page.locator('#challenge')).toHaveText('I am capable of anything');
  await page.locator('#wording').click();
  await expect(page.locator('#challenge')).toHaveText('I can');
  await expect(page.locator('#wording')).toHaveAttribute('aria-pressed', 'true');

  await page.reload();
  await page.locator('#begin').click();
  await expect(page.locator('#challenge')).toHaveText('I can do');
  await tapCard(page); await tapCard(page); await tapCard(page); await tapCard(page);
  await expect(page.locator('#challenge')).toHaveText('I can');
  await tapCard(page);
  await expect(page.locator('#response')).toHaveText('do it.');
  await expect(page.locator('#wording')).toHaveAttribute('aria-pressed', 'true');
  await page.locator('#wording').click();
  await expect(page.locator('#wording')).toHaveAttribute('aria-pressed', 'false');
  await expect(page.locator('#challenge')).toHaveText('I am capable of anything');
  await expect(page.locator('#response')).toHaveText('I put my mind to.');
});

test('from other families: heart and add a shared one, then share our own through the robot check', async ({ page }) => {
  // protects=the community loop in the app (browse, heart once, add offline-safe copy, share with contact and Turnstile token); fails_when=the chip is missing, a second heart counts, the added copy is lost on reload, or the share request lacks the token or text; no_claim=the real Worker and Turnstile (both mocked here; the Worker is covered by tests/worker.test.mjs)
  const sent = { hearts: 0, submissions: [] };
  await page.route('**/api/community', (route) => route.fulfill({ json: {
    siteKey: 'test-key',
    affirmations: [{ id: 'sub-1', category: 'Kindness', challenge: 'I share', response: 'what I have.', hearts: 4 }],
  } }));
  await page.route('**/api/hearts', (route) => { sent.hearts += 1; return route.fulfill({ json: { hearts: 5 } }); });
  await page.route('**/api/submissions', (route) => {
    sent.submissions.push(route.request().postDataJSON());
    return route.fulfill({ status: 201, json: { id: 'new-1' } });
  });
  await page.route('https://challenges.cloudflare.com/**', (route) => route.fulfill({
    contentType: 'text/javascript',
    body: 'window.turnstile = { render(el, o) { el.textContent = "robot check ok"; setTimeout(() => o.callback("pass"), 50); return 1; }, reset() {} };',
  }));

  await page.goto('/');
  await page.locator('#begin').click();
  await page.locator('#add-more').click();
  await page.getByRole('button', { name: 'From other families' }).click();
  await expect(page.locator('#suggestion-challenge')).toHaveText('I share');
  await expect(page.locator('#suggestion-meta')).toHaveText('Kindness · from another family');
  await page.locator('#suggestion-heart').click();
  await expect(page.locator('#suggestion-hearts')).toHaveText('5');
  await expect(page.locator('#suggestion-heart')).toHaveAttribute('aria-pressed', 'true');
  await page.locator('#suggestion-heart').click();
  expect(sent.hearts).toBe(1);
  await page.locator('#suggestion-add').click();
  await expect(page.locator('#adder-status')).toContainText("Added, and it's next");

  await page.locator('#writer-challenge').fill('When I feel left out,');
  await page.locator('#writer-response').fill('I know my family loves me.');
  await page.locator('#writer-submit').click();
  await page.locator('#adder-share').click();
  await expect(page.locator('#share-challenge')).toHaveText('When I feel left out,');
  await page.locator('#share-contact').fill('Pat');
  await expect(page.locator('#share-check')).toHaveText('robot check ok');
  await page.locator('#share-submit').click();
  await expect(page.locator('#share-status')).toHaveText('Sent. A grown-up reads every one before other families see it.');
  expect(sent.submissions).toEqual([{
    challenge: 'When I feel left out,', response: 'I know my family loves me.', category: 'Our Own', contact: 'Pat', turnstileToken: 'pass',
  }]);

  await page.reload();
  const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('bedtime-words-v1')));
  expect(saved.own.map((item) => [item.challenge, item.community || null, item.shared || false])).toEqual([
    ['I share', 'sub-1', false], ['When I feel left out,', null, true],
  ]);
  expect(saved.hearted).toEqual(['sub-1']);
});

test('another device: the link from the phone gives the desktop the same set', async ({ page, browser }) => {
  // protects=phone and desktop show the same affirmations after one link; fails_when=the link is not made, does not import, or imports without asking; no_claim=real share sheets or iOS clipboard (a stubbed share captures the link)
  await page.addInitScript(() => {
    navigator.share = async ({ url }) => { window.sharedUrl = url; };
  });
  await page.goto('/');
  await page.locator('#begin').click();
  await page.locator('#add-more').click();
  await page.locator('#writer-challenge').fill('When the night is dark,');
  await page.locator('#writer-response').fill('our house is warm.');
  await page.locator('#writer-submit').click();
  await expect(page.locator('#adder-status')).toContainText('Added to the rotation');
  await page.goto('/');
  await expect(page.locator('#start-count')).toHaveText('4 affirmations tonight');
  await page.locator('#open-settings').click();
  await page.locator('#send-set').click();
  await expect(page.locator('#device-status')).toHaveText('Open the link on your other device.');
  const link = await page.evaluate(() => window.sharedUrl);
  expect(link).toMatch(/\/#set=[\w-]+$/);

  const desktop = await browser.newContext({ baseURL: 'http://127.0.0.1:4173' });
  const other = await desktop.newPage();
  let asked = '';
  other.on('dialog', (dialog) => { asked = dialog.message(); dialog.accept(); });
  await other.goto(link);
  await expect(other.locator('#toast-text')).toHaveText('This device now has the same set.');
  expect(asked).toBe('Use the set from your other device? Its 4 affirmations replace the 3 on this one.');
  await expect(other.locator('#start-count')).toHaveText('4 affirmations tonight');
  expect(new URL(other.url()).hash).toBe('');
  const saved = await other.evaluate(() => JSON.parse(localStorage.getItem('bedtime-words-v1')));
  expect(saved.own.map((item) => item.response)).toEqual(['our house is warm.']);
  await desktop.close();
});

test('kitchen wall: connect with the code, the set goes to the wall, a change follows, and stop forgets the token', async ({ page }) => {
  // protects=pair then push from the phone (contract 2, 3, 5); fails_when=the claim or PUT bodies are wrong, the token is missing from the header, a change is not sent, an unchanged set is re-sent on open, the token survives "Stop", or Enter in the code box closes Settings; no_claim=the real Worker (mocked here; tests/wall.test.mjs covers it) and the wall display
  const TOKEN = 'P'.repeat(43);
  const sent = { claims: [], sets: [], deletes: [] };
  await page.route('**/api/wall/claim', (route) => {
    const body = route.request().postDataJSON();
    sent.claims.push(body);
    if (body.code !== 'ABC234') return route.fulfill({ status: 404, json: { error: 'no' } });
    return route.fulfill({ json: { pairing_id: 'pair-1', phone_token: TOKEN } });
  });
  await page.route('**/api/wall/set', (route) => {
    sent.sets.push({ auth: route.request().headers().authorization, body: route.request().postDataJSON() });
    return route.fulfill({ status: 204 });
  });
  await page.route('**/api/wall/pairing', (route) => {
    sent.deletes.push(route.request().headers().authorization);
    return route.fulfill({ status: 204 });
  });

  await page.goto('/');
  await page.locator('#open-settings').click();
  await expect(page.locator('#wall-paired')).toBeHidden();
  await page.locator('#wall-code').fill('zzz 999');
  await page.locator('#wall-connect-button').click();
  await expect(page.locator('#wall-status')).toHaveText("That code didn't match. Check the code on the wall and try again.");

  await page.locator('#wall-code').fill('abc 234');
  await page.locator('#wall-code').press('Enter');
  await expect(page.locator('#settings')).toBeVisible();
  await expect(page.locator('#wall-paired')).toBeVisible();
  await expect(page.locator('.wall-state')).toHaveText('Showing on the kitchen wall');
  await expect(page.locator('#wall-sent')).toContainText('Last sent');
  expect(sent.claims.at(-1)).toEqual({ code: 'ABC234' });
  expect(sent.sets).toHaveLength(1);
  expect(sent.sets[0].auth).toBe(`Bearer ${TOKEN}`);
  expect(sent.sets[0].body).toEqual({
    version: 1,
    items: [
      { key: '1', category: 'Confidence', challenge: 'I can do', response: 'hard things.' },
      { key: '2', category: 'Confidence', challenge: 'I believe', response: 'in myself.' },
      { key: '3', category: 'Confidence', challenge: 'I am capable of anything', response: 'I put my mind to.' },
    ],
  });
  const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('bedtime-words-v1')));
  expect(saved.wall.token).toBe(TOKEN);
  await page.locator('#settings .sheet-head button').click();

  // A change on the phone reaches the wall about 2 seconds later, with simpler words applied.
  await page.locator('#begin').click();
  for (let i = 0; i < 4; i += 1) await page.locator('#screen-card .half--challenge').click();
  await expect(page.locator('#challenge')).toHaveText('I am capable of anything');
  await page.locator('#wording').click();
  await page.locator('#add-more').click();
  await page.locator('#writer-challenge').fill('When the night is dark,');
  await page.locator('#writer-response').fill('our house is warm.');
  await page.locator('#writer-submit').click();
  await expect.poll(() => sent.sets.length, { timeout: 6000 }).toBe(2);
  const items = sent.sets[1].body.items;
  expect(items.map((item) => [item.challenge, item.response])).toEqual([
    ['I can do', 'hard things.'], ['I believe', 'in myself.'], ['I can', 'do it.'], ['When the night is dark,', 'our house is warm.'],
  ]);
  expect(items[3].key).toMatch(/^o-/);

  // Opening the app again with nothing changed sends nothing.
  await page.reload();
  await expect(page.locator('#start-count')).toHaveText('4 affirmations tonight');
  await page.waitForTimeout(2500);
  expect(sent.sets).toHaveLength(2);

  page.on('dialog', (dialog) => dialog.accept());
  await page.locator('#open-settings').click();
  await page.locator('#wall-stop').click();
  await expect(page.locator('#wall-status')).toHaveText('Stopped. The wall no longer gets your set.');
  await expect(page.locator('#wall-connect')).toBeVisible();
  expect(sent.deletes).toEqual([`Bearer ${TOKEN}`]);
  const after = await page.evaluate(() => JSON.parse(localStorage.getItem('bedtime-words-v1')));
  expect(after.wall).toBeNull();
});

test('kitchen wall: when the wall has ended the connection, the phone says to reconnect and keeps working', async ({ page }) => {
  // protects=401 handling on open; fails_when=the token is kept, the message is missing, or bedtime breaks; no_claim=why the wall disconnected
  await page.addInitScript(() => {
    if (localStorage.getItem('bedtime-words-v1')) return;
    localStorage.setItem('bedtime-words-v1', JSON.stringify({
      version: 1, rotation: [1, 2], own: [], simple: [], hearted: [], prefs: {}, device: 'dev-1',
      wall: { pairing: 'pair-1', token: 'Q'.repeat(43), sentAt: null, sent: null },
    }));
  });
  await page.route('**/api/wall/set', (route) => route.fulfill({ status: 401, json: { error: 'gone' } }));
  await page.goto('/');
  await expect(page.locator('#start-count')).toHaveText('2 affirmations tonight');
  await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem('bedtime-words-v1')).wall), { timeout: 6000 })
    .toEqual({ lost: true });
  await page.locator('#open-settings').click();
  await expect(page.locator('#wall-status')).toHaveText('The wall needs reconnecting. Enter the new code shown on the wall.');
  await expect(page.locator('#wall-connect')).toBeVisible();
  await page.locator('#settings .sheet-head button').click();
  await page.locator('#begin').click();
  await expect(page.locator('#challenge')).toHaveText('I can do');
});
