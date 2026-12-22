'use strict';

/**
 * Browser end-to-end tests with real Chrome (Playwright) against the local server:
 * - two independent student "devices" (separate browser contexts = separate storage)
 * - real marker photo upload through the original image-recognition scanner
 * - cloud claim, cross-device polling sync, duplicate protection with a stale client
 * - admin panel UI (seed defaults, add, edit, toggle, delete, rename, reset)
 * - local/offline fallback mode still works like the original static app
 *
 * Run from repo root:  node tests/e2e.test.js
 */

const fs = require('node:fs');
const assert = require('node:assert/strict');
const { chromium } = require('playwright-core');
const { startTestEnv, createRunner } = require('./helpers/harness.cjs');

const CHROME_CANDIDATES = [
  process.env.CHROME_PATH,
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium'
].filter(Boolean);

function findChrome() {
  for (const p of CHROME_CANDIDATES) if (fs.existsSync(p)) return p;
  throw new Error('No Chrome/Chromium executable found. Set CHROME_PATH to run E2E tests.');
}

(async () => {
  const { test, summary } = createRunner();
  const executablePath = findChrome();
  const launchArgs = [
    '--no-sandbox',
    '--use-fake-ui-for-media-stream',
    '--use-fake-device-for-media-stream',
    '--autoplay-policy=no-user-gesture-required'
  ];

  let browser = null;
  let env = null;
  let localEnv = null;
  const pageErrors = [];

  async function newDevice(label) {
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const page = await context.newPage();
    page.setDefaultTimeout(20000);
    page.on('pageerror', (err) => {
      pageErrors.push(`${label}: ${err.message}`);
      console.log(`[pageerror ${label}] ${err.message}`);
    });
    return { context, page };
  }

  async function waitText(page, text, timeout = 20000) {
    await page.waitForFunction((s) => document.body.innerText.includes(s), text, { timeout });
  }

  async function waitToast(page, text, timeout = 15000) {
    await page.waitForFunction((s) => {
      const t = document.getElementById('toast-container');
      return Boolean(t && t.innerText.includes(s));
    }, text, { timeout });
  }

  async function registerStudent(page, baseUrl, name, email, password) {
    await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#auth-form', { timeout: 25000 });
    await page.click('#tab-register');
    await page.fill('#auth-form input[name="name"]', name);
    await page.fill('#auth-form input[name="email"]', email);
    await page.fill('#auth-form input[name="password"]', password);
    await page.click('#auth-form button[type="submit"]');
    await waitText(page, `Welcome, ${name}`, 25000);
  }

  async function loginStudent(page, baseUrl, email, password, expectedName) {
    await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#auth-form', { timeout: 25000 });
    await page.fill('#auth-form input[name="email"]', email);
    await page.fill('#auth-form input[name="password"]', password);
    await page.click('#auth-form button[type="submit"]');
    await waitText(page, `Welcome, ${expectedName}`, 25000);
  }

  async function openScanner(page) {
    const startBtn = await page.locator('#dash-start-btn').count();
    if (startBtn) await page.click('#dash-start-btn', { force: true });
    else await page.click('[data-nav="scanner"]');
    await page.waitForSelector('#photo-scan-input', { state: 'attached', timeout: 20000 });
    await page.waitForFunction(() => typeof state !== 'undefined' && state.view === 'scanner');
    // Give the fake camera a moment to attach its stream (photo upload works even without it).
    await page.waitForTimeout(1400);
  }

  async function markerBuffer(page, treasureId) {
    const dataUrl = await page.evaluate((id) => {
      const item = DEFAULT_CAMPUS_LOCATIONS.find((t) => t.id === id);
      if (item) return generateMarkerDataUrl(item);
      const t = state.treasures.find((x) => x.id === id);
      return t && t.markerDataUrl ? t.markerDataUrl : null;
    }, treasureId);
    assert.ok(dataUrl && dataUrl.startsWith('data:image/png;base64,'), `marker image for ${treasureId} should be generatable`);
    return Buffer.from(dataUrl.split(',')[1], 'base64');
  }

  async function uploadMarker(page, treasureId) {
    const buffer = await markerBuffer(page, treasureId);
    await page.setInputFiles('#photo-scan-input', { name: `${treasureId}.png`, mimeType: 'image/png', buffer });
  }

  async function waitForFoundModal(page, expectedName, timeout = 25000) {
    await page.waitForFunction(() => {
      const m = document.getElementById('modal-container');
      return Boolean(m && !m.classList.contains('hidden') && m.innerText.includes('TREASURE FOUND!'));
    }, null, { timeout });
    await page.waitForFunction((n) => {
      const m = document.getElementById('modal-container');
      return Boolean(m && m.innerText.includes(n));
    }, expectedName, { timeout: 5000 });
  }

  async function claimViaPhoto(page, treasureId, expectedName) {
    await openScanner(page);
    await uploadMarker(page, treasureId);
    await waitForFoundModal(page, expectedName);
  }

  let a = null;
  let b = null;
  let admin = null;

  try {
    env = await startTestEnv({ name: 'e2e', poolMax: 10 });
    browser = await chromium.launch({ executablePath, headless: true, args: launchArgs });

    await test('cloud mode boots, registers a student and writes progress to PostgreSQL (not localStorage)', async () => {
      a = await newDevice('studentA');
      await a.page.goto(env.appUrl, { waitUntil: 'domcontentloaded' });
      await a.page.waitForSelector('#auth-form', { timeout: 25000 });
      await waitText(a.page, 'Cloud sync active');
      await a.page.click('#tab-register');
      await a.page.fill('#auth-form input[name="name"]', 'Aarav Sharma');
      await a.page.fill('#auth-form input[name="email"]', 'aarav@college.edu');
      await a.page.fill('#auth-form input[name="password"]', 'aarav-pass-123');
      await a.page.click('#auth-form button[type="submit"]');
      await waitText(a.page, 'Welcome, Aarav Sharma', 25000);

      const storage = await a.page.evaluate(() => ({
        legacy: localStorage.getItem('smart_campus_treasure_hunt_v1'),
        cloudSession: localStorage.getItem('treasure_hunt_cloud_auth')
      }));
      assert.equal(storage.legacy, null, 'cloud mode must not write game state to localStorage');
      assert.ok(storage.cloudSession, 'Supabase auth session should be persisted for the device');
      const profile = await env.pool.query(`select full_name, email from public.profiles where email = 'aarav@college.edu'`);
      assert.equal(profile.rows.length, 1);
      assert.equal(profile.rows[0].full_name, 'Aarav Sharma');
    });

    await test('a second student registers on an independent device', async () => {
      b = await newDevice('studentB');
      await registerStudent(b.page, env.appUrl, 'Diya Patil', 'diya@college.edu', 'diya-pass-123');
      await waitText(b.page, '0 / 0 Treasures');
      const profile = await env.pool.query(`select full_name from public.profiles where email = 'diya@college.edu'`);
      assert.equal(profile.rows.length, 1);
      assert.equal(profile.rows[0].full_name, 'Diya Patil');
    });

    await test('admin UI: wrong passphrase rejected, correct passphrase unlocks an empty panel', async () => {
      admin = await newDevice('admin');
      await admin.page.goto(env.appUrl, { waitUntil: 'domcontentloaded' });
      await admin.page.waitForSelector('#auth-form', { timeout: 25000 });
      await admin.page.click('#goto-admin-link');
      await admin.page.waitForSelector('#admin-login-form');
      await admin.page.fill('#admin-login-form input[name="password"]', 'definitely-wrong');
      await admin.page.click('#admin-login-form button[type="submit"]');
      await waitToast(admin.page, 'Incorrect administrator passphrase');
      assert.equal(await admin.page.locator('#admin-login-form').count(), 1);

      await admin.page.fill('#admin-login-form input[name="password"]', env.adminPassphrase);
      await admin.page.click('#admin-login-form button[type="submit"]');
      await waitText(admin.page, 'Administrator Dashboard');
      await admin.page.waitForSelector('#admin-seed-defaults');
      const tokenStored = await admin.page.evaluate(() => sessionStorage.getItem('treasure_hunt_admin_token_v1'));
      assert.ok(tokenStored && tokenStored.includes('.'), 'signed admin session token should be stored for the tab');
    });

    await test('admin UI: generating the 10 default treasures persists markers in PostgreSQL', async () => {
      await admin.page.click('#admin-seed-defaults');
      await waitToast(admin.page, 'Generated 10 default campus treasures', 30000);
      await admin.page.waitForSelector('[data-edit="TR-01"]', { timeout: 15000 });
      const cards = await admin.page.locator('[data-edit]').count();
      assert.equal(cards, 10);
      const db = await env.pool.query(`select count(*)::int as c, count(*) filter (where marker_data_url like 'data:image/png;base64,%')::int as markers from public.treasures where deleted_at is null`);
      assert.equal(db.rows[0].c, 10);
      assert.equal(db.rows[0].markers, 10);
    });

    await test('device A auto-syncs newly configured treasures without reloading', async () => {
      await a.page.bringToFront();
      await waitText(a.page, '0 / 10 Treasures', 30000);
    });

    await test('student A scans a real marker photo on the scanner; camera runs and claim is saved', async () => {
      await a.page.click('#dash-start-btn', { force: true });
      await a.page.waitForSelector('#photo-scan-input', { state: 'attached', timeout: 20000 });
      await a.page.waitForFunction(() => Boolean(state.stream) || Boolean(state.cameraError), null, { timeout: 15000 });
      const cam = await a.page.evaluate(() => ({
        scanning: Boolean(state.stream),
        cameraError: state.cameraError,
        tracks: state.stream ? state.stream.getVideoTracks().length : 0
      }));
      assert.equal(cam.cameraError, null, 'fake camera should start without error');
      assert.equal(cam.scanning, true, 'scanner should hold an active camera stream');
      assert.equal(cam.tracks, 1);

      await uploadMarker(a.page, 'TR-01');
      await waitForFoundModal(a.page, 'Golden Coffee Compass');
      const modalText = await a.page.locator('#modal-container').innerText();
      assert.ok(modalText.includes('+100 Points Awarded!'));
      await a.page.click('#modal-go-dash');
      await waitText(a.page, '1 / 10 Treasures (10%)');

      const db = await env.pool.query(`
        select d.points, t.name from public.discoveries d
        join public.profiles p on p.id = d.user_id
        join public.treasures t on t.id = d.treasure_id
        where p.email = 'aarav@college.edu' and d.treasure_id = 'TR-01'`);
      assert.equal(db.rows.length, 1);
      assert.equal(db.rows[0].points, 100);
      assert.equal(db.rows[0].name, 'Golden Coffee Compass');
    });

    await test('device B (other student) sees student A on the leaderboard via automatic polling sync', async () => {
      await b.page.bringToFront();
      await waitText(b.page, '0 / 10 Treasures', 30000);
      await b.page.click('[data-nav="leaderboard"]');
      // First poll fills the board (possibly before A claimed); keep waiting until A's claim appears.
      await b.page.waitForFunction(() => {
        const rows = Array.from(document.querySelectorAll('tbody tr')).map((r) => r.innerText);
        return rows.some((r) => r.includes('Aarav Sharma') && r.includes('1 / 10') && r.includes('100'));
      }, null, { timeout: 30000 });
      const rows = await b.page.evaluate(() => Array.from(document.querySelectorAll('tbody tr')).map((r) => r.innerText));
      assert.ok(rows[0].includes('Aarav Sharma'));
    });

    await test('same student on a second device cannot claim the treasure again (server-side duplicate protection)', async () => {
      const d = await newDevice('studentA-device2');
      try {
        await loginStudent(d.page, env.appUrl, 'aarav@college.edu', 'aarav-pass-123', 'Aarav Sharma');
        await waitText(d.page, '1 / 10 Treasures', 20000);
        await openScanner(d.page);
        // Simulate a stale client (e.g. another device claimed a moment ago and polling has not caught up yet).
        await d.page.evaluate(() => { state.discoveries = []; });
        await uploadMarker(d.page, 'TR-01');
        await waitToast(d.page, 'You already claimed "Golden Coffee Compass"', 25000);
        const modalOpen = await d.page.evaluate(() => {
          const m = document.getElementById('modal-container');
          return Boolean(m && !m.classList.contains('hidden') && m.innerText.includes('TREASURE FOUND!'));
        });
        assert.equal(modalOpen, false, 'a duplicate claim must never show the treasure-found modal');
        const db = await env.pool.query(`
          select count(*)::int as c from public.discoveries d join public.profiles p on p.id = d.user_id
          where p.email = 'aarav@college.edu' and d.treasure_id = 'TR-01'`);
        assert.equal(db.rows[0].c, 1);
        // After the 409 response the app refreshes state, so the stale duplicate is visible again.
        await d.page.waitForFunction(() => state.discoveries.some((x) => x.treasureId === 'TR-01'), null, { timeout: 15000 });
      } finally {
        await d.context.close();
      }
    });

    await test('student B claims the same treasure (different account) and another treasure; leaderboard updates', async () => {
      await b.page.bringToFront();
      await b.page.click('[data-nav="dashboard"]');
      await claimViaPhoto(b.page, 'TR-01', 'Golden Coffee Compass');
      await b.page.click('#modal-go-dash');
      await waitText(b.page, '1 / 10 Treasures (10%)');

      await claimViaPhoto(b.page, 'TR-02', 'Ascending Brass Key');
      const modalText = await b.page.locator('#modal-container').innerText();
      assert.ok(modalText.includes('+100 Points Awarded!'));
      await b.page.click('#modal-go-dash');
      await waitText(b.page, '2 / 10 Treasures (20%)');
      await waitText(b.page, '200');

      await b.page.click('[data-nav="leaderboard"]');
      await b.page.waitForFunction(() => {
        const rows = Array.from(document.querySelectorAll('tbody tr'));
        return rows.length >= 2 && rows[0].innerText.includes('Diya Patil') && rows[1].innerText.includes('Aarav Sharma');
      }, null, { timeout: 10000 });
      const rows = await b.page.evaluate(() => Array.from(document.querySelectorAll('tbody tr')).map((r) => r.innerText));
      assert.ok(rows[0].includes('2 / 10') && rows[0].includes('200'), rows[0]);
      assert.ok(rows[1].includes('1 / 10') && rows[1].includes('100'), rows[1]);
    });

    await test('admin UI: add, edit, toggle and delete a custom treasure', async () => {
      await admin.page.bringToFront();
      await admin.page.click('#admin-add-treasure');
      await admin.page.waitForSelector('#treasure-form');
      await admin.page.fill('#treasure-form input[name="id"]', 'TR-99');
      await admin.page.fill('#treasure-form input[name="name"]', 'Test Lantern');
      await admin.page.fill('#treasure-form input[name="location"]', 'Seminar Hall');
      await admin.page.fill('#treasure-form textarea[name="message"]', 'A custom lantern relic for testing.');
      await admin.page.fill('#treasure-form input[name="points"]', '130');
      await admin.page.click('#treasure-form button[type="submit"]');
      await waitToast(admin.page, 'Registered new treasure "Test Lantern"');
      await admin.page.waitForSelector('[data-edit="TR-99"]', { timeout: 15000 });

      await admin.page.click('[data-edit="TR-99"]');
      await admin.page.waitForSelector('#treasure-form');
      await admin.page.fill('#treasure-form input[name="name"]', 'Test Lantern Prime');
      await admin.page.fill('#treasure-form input[name="points"]', '140');
      await admin.page.click('#treasure-form button[type="submit"]');
      await waitToast(admin.page, 'Updated "Test Lantern Prime"');
      await admin.page.waitForFunction(() => {
        const card = document.querySelector('[data-edit="TR-99"]')?.closest('.glass-card');
        return Boolean(card && card.innerText.includes('Test Lantern Prime') && card.innerText.includes('140 pts'));
      });

      await admin.page.click('[data-toggle="TR-99"]');
      await waitToast(admin.page, 'is now Inactive');
      await admin.page.waitForFunction(() => {
        const card = document.querySelector('[data-edit="TR-99"]')?.closest('.glass-card');
        return Boolean(card && card.innerText.includes('INACTIVE'));
      });
      const inactiveDb = await env.pool.query(`select active from public.treasures where id = 'TR-99'`);
      assert.equal(inactiveDb.rows[0].active, false);

      await admin.page.click('[data-toggle="TR-99"]');
      await waitToast(admin.page, 'is now Active');
      await admin.page.waitForFunction(() => {
        const card = document.querySelector('[data-edit="TR-99"]')?.closest('.glass-card');
        return Boolean(card && card.innerText.includes('ACTIVE') && !card.innerText.includes('INACTIVE'));
      });

      await admin.page.click('[data-del="TR-99"]');
      await admin.page.waitForSelector('#confirm-del-btn');
      await admin.page.click('#confirm-del-btn');
      await waitToast(admin.page, 'Removed treasure TR-99');
      await admin.page.waitForFunction(() => !document.querySelector('[data-edit="TR-99"]'), null, { timeout: 15000 });
      const deleted = await env.pool.query(`select deleted_at from public.treasures where id = 'TR-99'`);
      assert.ok(deleted.rows[0].deleted_at, 'deleted treasure should be soft-deleted in PostgreSQL');
    });

    await test('admin UI: rename event and reset all player progress, keeping treasures and sessions', async () => {
      await admin.page.click('[data-admintab="settings"]');
      await admin.page.waitForSelector('#event-title-input');
      await admin.page.fill('#event-title-input', "Riddhi's Campus Quest 2027");
      await admin.page.click('#save-title-btn');
      await waitToast(admin.page, 'Event title updated.');
      await admin.page.waitForFunction(() => state.eventTitle === "Riddhi's Campus Quest 2027");
      const stateAfterRename = await (await fetch(env.appUrl + '/api/state')).json();
      assert.equal(stateAfterRename.eventTitle, "Riddhi's Campus Quest 2027");

      await admin.page.click('#reset-game-btn');
      await admin.page.waitForSelector('#confirm-reset-btn');
      await admin.page.click('#confirm-reset-btn');
      await waitToast(admin.page, 'Game reset complete');
      const db = await env.pool.query(`select count(*)::int as c from public.discoveries`);
      assert.equal(db.rows[0].c, 0);
      const left = await env.pool.query(`select count(*)::int as c from public.treasures where deleted_at is null and active = true`);
      assert.equal(left.rows[0].c, 10, 'reset must keep the configured treasures');
      const stateAfterReset = await (await fetch(env.appUrl + '/api/state')).json();
      assert.equal(stateAfterReset.discoveries.length, 0);
      assert.equal(stateAfterReset.eventTitle, "Riddhi's Campus Quest 2027");
    });

    await test('student device A keeps its login session after reload and sees the reset progress', async () => {
      await a.page.bringToFront();
      await a.page.reload({ waitUntil: 'domcontentloaded' });
      await waitText(a.page, 'Welcome, Aarav Sharma', 25000);
      await waitText(a.page, '0 / 10 Treasures (0%)');
      const stats = await a.page.evaluate(() => getUserStats(state.currentUser.id));
      assert.equal(stats.foundCount, 0);
      assert.equal(stats.totalPoints, 0);
    });

    await test('student device A can claim again after the event reset', async () => {
      await a.page.bringToFront();
      await claimViaPhoto(a.page, 'TR-01', 'Golden Coffee Compass');
      await a.page.click('#modal-go-dash');
      await waitText(a.page, '1 / 10 Treasures (10%)');
      const db = await env.pool.query(`
        select count(*)::int as c from public.discoveries d join public.profiles p on p.id = d.user_id
        where p.email = 'aarav@college.edu' and d.treasure_id = 'TR-01'`);
      assert.equal(db.rows[0].c, 1);
    });

    await test('admin UI: locking the admin panel clears the admin session token', async () => {
      await admin.page.bringToFront();
      await admin.page.click('#admin-logout-btn');
      await admin.page.waitForSelector('#auth-form', { timeout: 15000 });
      const token = await admin.page.evaluate(() => sessionStorage.getItem('treasure_hunt_admin_token_v1'));
      assert.equal(token, null);
      const adminState = await fetch(env.appUrl + '/api/admin/state');
      assert.equal(adminState.status, 401);
    });

    await test('no uncaught JavaScript errors occurred in cloud-mode browser sessions', async () => {
      assert.deepEqual(pageErrors, []);
    });

    // ------------------------------------------------------------------ local fallback mode
    await browser.close();
    browser = null;
    await env.stop();
    env = null;

    await test('local fallback mode (no cloud env) still works like the original static app', async () => {
      localEnv = await startTestEnv({ cloud: false, name: 'e2e-local', poolMax: 4 });
      browser = await chromium.launch({ executablePath, headless: true, args: launchArgs });
      const local = await newDevice('local');
      try {
        await local.page.goto(localEnv.appUrl, { waitUntil: 'domcontentloaded' });
        await local.page.waitForSelector('#auth-form', { timeout: 25000 });
        const body = await local.page.evaluate(() => document.body.innerText);
        assert.ok(!body.includes('Cloud sync active'), 'local mode should not advertise cloud sync');
        await local.page.click('#tab-register');
        await local.page.fill('#auth-form input[name="name"]', 'Local Tester');
        await local.page.fill('#auth-form input[name="email"]', 'local@college.edu');
        await local.page.fill('#auth-form input[name="password"]', 'local-pass-123');
        await local.page.click('#auth-form button[type="submit"]');
        await waitText(local.page, 'Welcome, Local Tester', 20000);
        await waitText(local.page, '0 / 10 Treasures (0%)');
        const storedUser = await local.page.evaluate(() => {
          const raw = localStorage.getItem('smart_campus_treasure_hunt_v1');
          return raw ? JSON.parse(raw) : null;
        });
        assert.ok(storedUser && storedUser.users.some((u) => u.email === 'local@college.edu'), 'local mode should persist to localStorage');

        await claimViaPhoto(local.page, 'TR-01', 'Golden Coffee Compass');
        await local.page.click('#modal-go-dash');
        await waitText(local.page, '1 / 10 Treasures (10%)');
        const stored = await local.page.evaluate(() => JSON.parse(localStorage.getItem('smart_campus_treasure_hunt_v1')));
        assert.equal(stored.discoveries.length, 1);
        assert.equal(stored.discoveries[0].treasureId, 'TR-01');
      } finally {
        await local.context.close();
      }
    });

    await test('no uncaught JavaScript errors occurred in local-mode browser session', async () => {
      // Only look at errors collected after the local-mode test started (pageErrors was checked earlier for cloud).
      const localErrors = pageErrors.filter((e) => e.startsWith('local:'));
      assert.deepEqual(localErrors, []);
    });
  } catch (err) {
    console.error('E2E runner crashed:', err);
    process.exitCode = 1;
  } finally {
    try { if (browser) await browser.close(); } catch (_) {}
    try { if (env) await env.stop(); } catch (_) {}
    try { if (localEnv) await localEnv.stop(); } catch (_) {}
    const ok = summary();
    process.exit(ok && !process.exitCode ? 0 : 1);
  }
})().catch((err) => {
  console.error('E2E fatal:', err);
  process.exit(1);
});
