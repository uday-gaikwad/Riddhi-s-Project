'use strict';

/**
 * Backend integration tests — run against a REAL local PostgreSQL instance with the
 * production migration applied, the production server/lib code, and the actual API
 * route handlers from /api (no database mocks).
 *
 * Run from repo root:  node tests/api.test.js
 */

const assert = require('node:assert/strict');
const { Client } = require('pg');
const { startTestEnv, createRunner } = require('./helpers/harness.cjs');

const TINY_MARKER = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const TINY_ART = TINY_MARKER;

(async () => {
  const env = await startTestEnv({ name: 'api', poolMax: 10 });
  const { test, summary } = createRunner();

  async function api(path, { method = 'GET', token, adminToken, body, headers = {} } = {}) {
    const h = Object.assign({}, headers);
    if (token) h.Authorization = `Bearer ${token}`;
    if (adminToken) h['X-Admin-Token'] = adminToken;
    if (body !== undefined) h['Content-Type'] = 'application/json';
    const res = await fetch(env.appUrl + path, {
      method,
      headers: h,
      body: body !== undefined ? JSON.stringify(body) : undefined
    });
    let data = null;
    try { data = await res.json(); } catch (_) { data = null; }
    return { status: res.status, data };
  }

  function treasure(id, overrides = {}) {
    return Object.assign({
      id,
      name: `${id} Relic`,
      location: 'Test Location',
      message: `Message for ${id}`,
      points: 100,
      active: true,
      markerDataUrl: TINY_MARKER,
      treasureImageUrl: TINY_ART,
      color: '#fbbf24',
      accent: '#78350f',
      symbol: 'TEST'
    }, overrides);
  }

  let adminToken = null;
  let alice = null;
  let bob = null;

  try {
    // ------------------------------------------------------------------ config
    await test('GET /api/config advertises cloud mode with public Supabase settings only', async () => {
      const { status, data } = await api('/api/config');
      assert.equal(status, 200);
      assert.equal(data.cloudEnabled, true);
      assert.equal(data.supabaseUrl, env.gotrueUrl);
      assert.equal(data.supabaseAnonKey, 'local-test-anon-key');
      assert.ok(data.pollIntervalMs >= 4000);
      const serialized = JSON.stringify(data);
      assert.ok(!serialized.includes(process.env.DATABASE_URL), 'must never expose DATABASE_URL');
      assert.ok(!serialized.includes(process.env.ADMIN_SESSION_SECRET), 'must never expose admin secret');
      assert.ok(!serialized.includes(process.env.ADMIN_PASSPHRASE_HASH), 'must never expose admin hash');
      const wrong = await api('/api/config', { method: 'POST' });
      assert.equal(wrong.status, 405);
    });

    // ------------------------------------------------------------------ migration / DB-level security
    await test('migration creates UNIQUE(user_id, treasure_id), enables RLS and locks down anon access', async () => {
      const constraint = await env.pool.query(
        `select conname, contype from pg_constraint
          where conrelid = 'public.discoveries'::regclass and contype = 'u'`
      );
      assert.ok(constraint.rows.some((r) => r.conname === 'discoveries_user_treasure_key'));

      for (const table of ['profiles', 'treasures', 'discoveries', 'game_settings']) {
        const r = await env.pool.query(
          `select relrowsecurity from pg_class where oid = $1::regclass`, [`public.${table}`]
        );
        assert.equal(r.rows[0].relrowsecurity, true, `${table} must have RLS enabled`);
      }
      const priv = await env.pool.query(`
        select
          has_table_privilege('anon', 'public.discoveries', 'SELECT') as anon_select_disc,
          has_table_privilege('anon', 'public.treasures', 'SELECT') as anon_select_treasures,
          has_table_privilege('authenticated', 'public.discoveries', 'INSERT') as auth_insert_disc,
          has_function_privilege('anon', 'public.claim_treasure(uuid,text)', 'EXECUTE') as anon_claim,
          has_function_privilege('authenticated', 'public.claim_treasure(uuid,text)', 'EXECUTE') as auth_claim,
          has_function_privilege('service_role', 'public.claim_treasure(uuid,text)', 'EXECUTE') as service_claim
      `);
      const p = priv.rows[0];
      assert.equal(p.anon_select_disc, false);
      assert.equal(p.anon_select_treasures, false);
      assert.equal(p.auth_insert_disc, false);
      assert.equal(p.anon_claim, false);
      assert.equal(p.auth_claim, false);
      assert.equal(p.service_claim, true);

      // insert into game_settings with a wrong id must fail (single-row guard)
      await assert.rejects(env.pool.query(`insert into public.game_settings (id, event_title) values (false, 'x')`));
      const settings = await env.pool.query('select count(*)::int as c from public.game_settings');
      assert.equal(settings.rows[0].c, 1);
    });

    // ------------------------------------------------------------------ admin auth
    await test('admin login rejects wrong passphrase and accepts the configured one', async () => {
      const wrong = await api('/api/admin/login', { method: 'POST', body: { passphrase: 'not-the-passphrase' } });
      assert.equal(wrong.status, 401);
      assert.equal(wrong.data.ok, false);
      const empty = await api('/api/admin/login', { method: 'POST', body: {} });
      assert.equal(empty.status, 400);
      const good = await api('/api/admin/login', {
        method: 'POST',
        body: { passphrase: env.adminPassphrase },
        headers: { 'x-forwarded-for': '198.51.100.10' }
      });
      assert.equal(good.status, 200);
      assert.equal(good.data.ok, true);
      assert.ok(good.data.token && good.data.token.split('.').length === 2);
      adminToken = good.data.token;
    });

    await test('admin endpoints reject missing, malformed and tampered tokens', async () => {
      assert.equal((await api('/api/admin/state')).status, 401);
      assert.equal((await api('/api/admin/state', { adminToken: 'garbage' })).status, 401);
      const parts = adminToken.split('.');
      const tamperedPayload = Buffer.from(JSON.stringify({ role: 'admin', iat: 1, exp: 9999999999 })).toString('base64url');
      assert.equal((await api('/api/admin/state', { adminToken: `${tamperedPayload}.${parts[1]}` })).status, 401);
      const badSig = parts[1].slice(0, -2) + (parts[1].endsWith('aa') ? 'bb' : 'aa');
      assert.equal((await api('/api/admin/state', { adminToken: `${parts[0]}.${badSig}` })).status, 401);
      assert.equal((await api('/api/admin/treasures', { method: 'POST', body: { action: 'delete', id: 'T-ALPHA' } })).status, 401);
      assert.equal((await api('/api/admin/settings', { method: 'POST', body: { eventTitle: 'Hacked' } })).status, 401);
      // the admin token must not be accepted as a student access token
      assert.equal((await api('/api/state', { token: adminToken })).status, 401);
    });

    // ------------------------------------------------------------------ admin treasure CRUD
    await test('admin can create treasures; duplicates and invalid payloads are rejected', async () => {
      const created = await api('/api/admin/treasures', {
        method: 'POST', adminToken, body: { action: 'create', treasure: treasure('T-ALPHA', { points: 150 }) }
      });
      assert.equal(created.status, 201);
      assert.equal(created.data.ok, true);
      assert.equal(created.data.treasure.points, 150);

      const duplicate = await api('/api/admin/treasures', {
        method: 'POST', adminToken, body: { action: 'create', treasure: treasure('T-ALPHA') }
      });
      assert.equal(duplicate.status, 409);
      assert.equal(duplicate.data.error, 'treasure_exists');

      const tooManyPoints = await api('/api/admin/treasures', {
        method: 'POST', adminToken, body: { action: 'create', treasure: treasure('T-BAD', { points: 999999 }) }
      });
      assert.equal(tooManyPoints.status, 400);
      const badImage = await api('/api/admin/treasures', {
        method: 'POST', adminToken, body: { action: 'create', treasure: treasure('T-BAD', { markerDataUrl: 'javascript:alert(1)' }) }
      });
      assert.equal(badImage.status, 400);
      const badId = await api('/api/admin/treasures', {
        method: 'POST', adminToken, body: { action: 'create', treasure: treasure('../evil') }
      });
      assert.equal(badId.status, 400);

      for (const t of [
        treasure('T-BETA', { points: 120 }),
        treasure('T-GAMMA', { points: 80 }),
        treasure('T-INACTIVE', { points: 50, active: false }),
        treasure('T-DEL', { points: 75 })
      ]) {
        const r = await api('/api/admin/treasures', { method: 'POST', adminToken, body: { action: 'create', treasure: t } });
        assert.equal(r.status, 201, `create ${t.id}`);
      }
    });

    await test('admin create_many seeds treasures atomically and skips existing IDs', async () => {
      const batch = [treasure('T-CONC-1', { points: 100 }), treasure('T-CONC-2', { points: 200 }), treasure('T-RACE-3', { points: 100 })];
      const first = await api('/api/admin/treasures', { method: 'POST', adminToken, body: { action: 'create_many', treasures: batch } });
      assert.equal(first.status, 201);
      assert.equal(first.data.inserted, 3);
      const second = await api('/api/admin/treasures', { method: 'POST', adminToken, body: { action: 'create_many', treasures: batch } });
      assert.equal(second.status, 201);
      assert.equal(second.data.inserted, 0);
      assert.equal(second.data.skipped, 3);
      const count = await env.pool.query(`select count(*)::int as c from public.treasures where id like 'T-CONC-%' or id = 'T-RACE-3'`);
      assert.equal(count.rows[0].c, 3);
    });

    await test('admin state returns all non-deleted treasures with full details (including inactive)', async () => {
      const { status, data } = await api('/api/admin/state', { adminToken });
      assert.equal(status, 200);
      assert.equal(data.treasures.length, 8);
      const inactive = data.treasures.find((t) => t.id === 'T-INACTIVE');
      assert.equal(inactive.active, false);
      assert.equal(inactive.name, 'T-INACTIVE Relic');
      assert.equal(inactive.markerDataUrl, TINY_MARKER);
      assert.ok(data.eventTitle);
    });

    // ------------------------------------------------------------------ anonymous + auth state
    await test('anonymous state exposes only active marker data (no hidden names/locations)', async () => {
      const { status, data } = await api('/api/state');
      assert.equal(status, 200);
      assert.equal(data.me, null);
      assert.equal(data.treasures.length, 7);
      const alpha = data.treasures.find((t) => t.id === 'T-ALPHA');
      assert.deepEqual(Object.keys(alpha).sort(), ['active', 'id', 'markerDataUrl']);
      assert.ok(!data.treasures.some((t) => t.id === 'T-INACTIVE'));
      assert.deepEqual(data.discoveries, []);
      assert.deepEqual(data.users, []);
    });

    await test('students can register (profile auto-created by trigger) and fetch their own snapshot', async () => {
      const a = await env.signUp('alice@college.edu', 'alice-pass-123', 'Alice Sharma');
      const b = await env.signUp('bob@college.edu', 'bob-pass-123', 'Bob Verma');
      alice = { token: a.access_token, id: a.user.id, email: a.user.email };
      bob = { token: b.access_token, id: b.user.id, email: b.user.email };

      const duplicate = await fetch(`${env.gotrueUrl}/auth/v1/signup`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'alice@college.edu', password: 'whatever-123' })
      });
      assert.equal(duplicate.status, 422);

      const stateA = await api('/api/state', { token: alice.token });
      assert.equal(stateA.status, 200);
      assert.equal(stateA.data.me.id, alice.id);
      assert.equal(stateA.data.me.name, 'Alice Sharma');
      assert.equal(stateA.data.me.email, 'alice@college.edu');
      assert.ok(!('passwordHash' in stateA.data.me));
      assert.equal(stateA.data.users.length, 2);
      assert.equal(stateA.data.treasures.length, 7);
      const alpha = stateA.data.treasures.find((t) => t.id === 'T-ALPHA');
      assert.ok(!('name' in alpha), 'undiscovered treasure details must stay hidden');
      assert.deepEqual(stateA.data.discoveries, []);

      const invalid = await api('/api/state', { token: 'not-a-real-token' });
      assert.equal(invalid.status, 401);
    });

    // ------------------------------------------------------------------ claim validation
    await test('claim endpoint requires a valid student token and valid treasure', async () => {
      assert.equal((await api('/api/claim', { method: 'POST', body: { treasureId: 'T-ALPHA' } })).status, 401);
      assert.equal((await api('/api/claim', { method: 'POST', token: 'fake', body: { treasureId: 'T-ALPHA' } })).status, 401);
      assert.equal((await api('/api/claim', { method: 'POST', token: alice.token, body: {} })).status, 400);
      assert.equal((await api('/api/claim', { method: 'POST', token: alice.token, body: { treasureId: 'T-NOPE' } })).status, 404);
      const inactive = await api('/api/claim', { method: 'POST', token: alice.token, body: { treasureId: 'T-INACTIVE' } });
      assert.equal(inactive.status, 404);
      assert.equal(inactive.data.code, 'treasure_not_found');
      assert.equal((await api('/api/claim', { method: 'GET', token: alice.token })).status, 405);
    });

    // ------------------------------------------------------------------ claim + scoring + data minimisation
    await test('claim awards DB-defined points, ignores client-supplied points/userId, and reveals only claimed treasure', async () => {
      const res = await api('/api/claim', {
        method: 'POST', token: alice.token,
        body: { treasureId: 't-alpha', points: 999999, userId: bob.id }
      });
      assert.equal(res.status, 200);
      assert.equal(res.data.ok, true);
      assert.equal(res.data.code, 'claimed');
      assert.equal(res.data.record.userId, alice.id, 'userId must come from the verified token, never the body');
      assert.equal(res.data.record.treasureId, 'T-ALPHA');
      assert.equal(res.data.record.points, 150, 'points must come from the treasures table');
      assert.equal(res.data.treasure.name, 'T-ALPHA Relic');

      const db = await env.pool.query('select user_id, points from public.discoveries where treasure_id = $1', ['T-ALPHA']);
      assert.equal(db.rows.length, 1);
      assert.equal(db.rows[0].user_id, alice.id);
      assert.equal(db.rows[0].points, 150);

      const stateA = await api('/api/state', { token: alice.token });
      assert.equal(stateA.data.discoveries.length, 1);
      const alpha = stateA.data.treasures.find((t) => t.id === 'T-ALPHA');
      assert.equal(alpha.name, 'T-ALPHA Relic');
      assert.equal(alpha.location, 'Test Location');
      assert.ok(alpha.treasureImageUrl);
      const beta = stateA.data.treasures.find((t) => t.id === 'T-BETA');
      assert.ok(!('name' in beta), 'other treasures must still hide details');
    });

    await test('duplicate claim by the same student is rejected with HTTP 409', async () => {
      const dup = await api('/api/claim', { method: 'POST', token: alice.token, body: { treasureId: 'T-ALPHA' } });
      assert.equal(dup.status, 409);
      assert.equal(dup.data.ok, false);
      assert.equal(dup.data.code, 'already_claimed');
      assert.equal(dup.data.treasure.name, 'T-ALPHA Relic');
      const db = await env.pool.query('select count(*)::int as c from public.discoveries where user_id = $1 and treasure_id = $2', [alice.id, 'T-ALPHA']);
      assert.equal(db.rows[0].c, 1);
    });

    await test('a second student can claim the same treasure independently', async () => {
      const res = await api('/api/claim', { method: 'POST', token: bob.token, body: { treasureId: 'T-ALPHA' } });
      assert.equal(res.status, 200);
      assert.equal(res.data.record.userId, bob.id);
      assert.equal(res.data.record.points, 150);

      const anon = await api('/api/state');
      assert.equal(anon.data.discoveries.length, 2);
      assert.equal(anon.data.users.length, 2);
      const users = await env.pool.query('select count(*)::int as c from public.profiles');
      assert.equal(users.rows[0].c, 2);
    });

    // ------------------------------------------------------------------ concurrency
    await test('10 simultaneous claims by the same student for one treasure produce exactly one row', async () => {
      const attempts = await Promise.all(Array.from({ length: 10 }, () =>
        api('/api/claim', { method: 'POST', token: alice.token, body: { treasureId: 'T-CONC-1' } })
      ));
      const okCount = attempts.filter((r) => r.status === 200 && r.data.ok).length;
      const dupCount = attempts.filter((r) => r.status === 409 && r.data.code === 'already_claimed').length;
      assert.equal(okCount, 1, 'exactly one concurrent claim must succeed');
      assert.equal(dupCount, 9, 'all other concurrent claims must be rejected as duplicates');
      const db = await env.pool.query('select count(*)::int as c, min(points)::int as pts from public.discoveries where user_id = $1 and treasure_id = $2', [alice.id, 'T-CONC-1']);
      assert.equal(db.rows[0].c, 1);
      assert.equal(db.rows[0].pts, 100);
    });

    await test('two different students claiming simultaneously both succeed exactly once each', async () => {
      const aliceCalls = Array.from({ length: 8 }, () => api('/api/claim', { method: 'POST', token: alice.token, body: { treasureId: 'T-RACE-3' } }));
      const bobCalls = Array.from({ length: 8 }, () => api('/api/claim', { method: 'POST', token: bob.token, body: { treasureId: 'T-RACE-3' } }));
      const attempts = await Promise.all([...aliceCalls, ...bobCalls]);
      assert.equal(attempts.filter((r) => r.status === 200).length, 2, 'one success per student');
      assert.equal(attempts.filter((r) => r.status === 409).length, 14);
      assert.equal(attempts.every((r) => r.status === 200 || r.status === 409), true);
      const db = await env.pool.query('select user_id, count(*)::int as c from public.discoveries where treasure_id = $1 group by user_id order by c desc', ['T-RACE-3']);
      assert.equal(db.rows.length, 2);
      assert.equal(db.rows[0].c, 1);
      assert.equal(db.rows[1].c, 1);
    });

    await test('database itself rejects a duplicate discovery row and concurrent DB-level claims (bypassing the API)', async () => {
      await assert.rejects(
        env.pool.query('insert into public.discoveries (user_id, treasure_id, points) values ($1, $2, 999)', [alice.id, 'T-CONC-1']),
        (err) => err && err.code === '23505'
      );

      const c1 = new Client({ connectionString: env.databaseUrl });
      const c2 = new Client({ connectionString: env.databaseUrl });
      await Promise.all([c1.connect(), c2.connect()]);
      try {
        const [r1, r2] = await Promise.all([
          c1.query('select public.claim_treasure($1, $2) as result', [alice.id, 'T-CONC-2']),
          c2.query('select public.claim_treasure($1, $2) as result', [alice.id, 'T-CONC-2'])
        ]);
        const codes = [r1.rows[0].result.code, r2.rows[0].result.code].sort();
        assert.deepEqual(codes, ['already_claimed', 'claimed']);
        const db = await env.pool.query('select count(*)::int as c from public.discoveries where user_id = $1 and treasure_id = $2', [alice.id, 'T-CONC-2']);
        assert.equal(db.rows[0].c, 1);
      } finally {
        await Promise.all([c1.end(), c2.end()]);
      }
    });

    // ------------------------------------------------------------------ admin updates affect scoring
    await test('admin update and toggle changes are enforced by the database on the next claim', async () => {
      const updated = await api('/api/admin/treasures', {
        method: 'POST', adminToken,
        body: { action: 'update', treasure: treasure('T-BETA', { name: 'Beta Prime', points: 180, location: 'New Spot', message: 'Updated message' }) }
      });
      assert.equal(updated.status, 200);
      assert.equal(updated.data.treasure.name, 'Beta Prime');
      assert.equal(updated.data.treasure.points, 180);

      const claimed = await api('/api/claim', { method: 'POST', token: bob.token, body: { treasureId: 'T-BETA' } });
      assert.equal(claimed.status, 200);
      assert.equal(claimed.data.record.points, 180);
      assert.equal(claimed.data.treasure.name, 'Beta Prime');

      const toggledOff = await api('/api/admin/treasures', { method: 'POST', adminToken, body: { action: 'toggle', id: 'T-GAMMA' } });
      assert.equal(toggledOff.status, 200);
      assert.equal(toggledOff.data.treasure.active, false);
      const blocked = await api('/api/claim', { method: 'POST', token: bob.token, body: { treasureId: 'T-GAMMA' } });
      assert.equal(blocked.status, 404, 'inactive treasure must not be claimable');

      const toggledOn = await api('/api/admin/treasures', { method: 'POST', adminToken, body: { action: 'toggle', id: 'T-GAMMA' } });
      assert.equal(toggledOn.data.treasure.active, true);
      const allowed = await api('/api/claim', { method: 'POST', token: bob.token, body: { treasureId: 'T-GAMMA' } });
      assert.equal(allowed.status, 200);
      assert.equal(allowed.data.record.points, 80);

      assert.equal((await api('/api/admin/treasures', { method: 'POST', adminToken, body: { action: 'toggle', id: 'T-NOPE' } })).status, 404);
      assert.equal((await api('/api/admin/treasures', { method: 'POST', adminToken, body: { action: 'update', treasure: treasure('T-NOPE') } })).status, 404);
      assert.equal((await api('/api/admin/treasures', { method: 'POST', adminToken, body: { action: 'explode' } })).status, 400);
    });

    await test('deleting a treasure hides it from the hunt while preserving historical discovery logs', async () => {
      const del = await api('/api/admin/treasures', { method: 'POST', adminToken, body: { action: 'delete', id: 'T-DEL' } });
      assert.equal(del.status, 200);
      assert.equal(del.data.deletedId, 'T-DEL');
      const state = await api('/api/state', { token: bob.token });
      assert.ok(!state.data.treasures.some((t) => t.id === 'T-DEL'));
      const claimDeleted = await api('/api/claim', { method: 'POST', token: bob.token, body: { treasureId: 'T-DEL' } });
      assert.equal(claimDeleted.status, 404);
      const admin = await api('/api/admin/state', { adminToken });
      assert.ok(!admin.data.treasures.some((t) => t.id === 'T-DEL'));
      assert.equal((await api('/api/admin/treasures', { method: 'POST', adminToken, body: { action: 'delete', id: 'T-DEL' } })).status, 404);

      // history preserved
      await api('/api/admin/treasures', { method: 'POST', adminToken, body: { action: 'create', treasure: treasure('T-HIST', { points: 55 }) } });
      const histClaim = await api('/api/claim', { method: 'POST', token: bob.token, body: { treasureId: 'T-HIST' } });
      assert.equal(histClaim.status, 200);
      await api('/api/admin/treasures', { method: 'POST', adminToken, body: { action: 'delete', id: 'T-HIST' } });
      const admin2 = await api('/api/admin/state', { adminToken });
      assert.ok(!admin2.data.treasures.some((t) => t.id === 'T-HIST'));
      assert.ok(admin2.data.discoveries.some((d) => d.userId === bob.id && d.treasureId === 'T-HIST' && d.points === 55), 'discovery log must survive deletion');
    });

    // ------------------------------------------------------------------ settings + reset
    await test('admin can rename the event and reset player progress without deleting treasures', async () => {
      const bad = await api('/api/admin/settings', { method: 'POST', adminToken, body: { eventTitle: '   ' } });
      assert.equal(bad.status, 400);
      const renamed = await api('/api/admin/settings', { method: 'POST', adminToken, body: { eventTitle: 'Founders Day Hunt 2027' } });
      assert.equal(renamed.status, 200);
      assert.equal(renamed.data.eventTitle, 'Founders Day Hunt 2027');
      assert.equal((await api('/api/state')).data.eventTitle, 'Founders Day Hunt 2027');

      const before = await env.pool.query('select count(*)::int as c from public.discoveries');
      assert.ok(before.rows[0].c > 0);
      const startedBefore = (await api('/api/state')).data.eventStartedAt;

      const reset = await api('/api/admin/settings', { method: 'POST', adminToken, body: { action: 'reset' } });
      assert.equal(reset.status, 200);
      assert.equal(reset.data.reset, true);
      assert.equal(reset.data.eventTitle, 'Founders Day Hunt 2027');

      const after = await env.pool.query('select count(*)::int as c from public.discoveries');
      assert.equal(after.rows[0].c, 0);
      const treasuresLeft = await env.pool.query('select count(*)::int as c from public.treasures where deleted_at is null');
      assert.ok(treasuresLeft.rows[0].c >= 7, 'treasures and markers must survive a reset');
      const anon = await api('/api/state');
      assert.equal(anon.data.eventTitle, 'Founders Day Hunt 2027');
      assert.notEqual(anon.data.eventStartedAt, startedBefore);
      assert.deepEqual(anon.data.discoveries, []);

      // After a reset the same student can claim the same treasure again (new event).
      const reclaim = await api('/api/claim', { method: 'POST', token: alice.token, body: { treasureId: 'T-ALPHA' } });
      assert.equal(reclaim.status, 200);
      assert.equal(reclaim.data.record.points, 150);
    });

    await test('admin login is rate limited after repeated failures', async () => {
      const headers = { 'x-forwarded-for': '203.0.113.77' };
      let saw429 = false;
      for (let i = 0; i < 9; i++) {
        const r = await api('/api/admin/login', { method: 'POST', body: { passphrase: 'wrong-guess' }, headers });
        if (r.status === 429) { saw429 = true; break; }
        assert.equal(r.status, 401);
      }
      assert.equal(saw429, true, 'expected HTTP 429 after repeated wrong passphrases');
      const goodButLimited = await api('/api/admin/login', { method: 'POST', body: { passphrase: env.adminPassphrase }, headers });
      assert.equal(goodButLimited.status, 429, 'rate limit must also block further guesses from the same IP');
    });

    await test('leaderboard data from state snapshot is consistent across two accounts', async () => {
      // After reset: Alice reclaimed T-ALPHA (150). Bob has nothing yet. Bob claims two treasures.
      await api('/api/claim', { method: 'POST', token: bob.token, body: { treasureId: 'T-CONC-1' } }); // 100
      await api('/api/claim', { method: 'POST', token: bob.token, body: { treasureId: 'T-GAMMA' } }); // 80
      const state = await api('/api/state');
      const activeIds = new Set(state.data.treasures.map((t) => t.id));
      const board = state.data.users.map((u) => {
        const discs = state.data.discoveries.filter((d) => d.userId === u.id);
        const activeFound = new Set(discs.filter((d) => activeIds.has(d.treasureId)).map((d) => d.treasureId));
        return { id: u.id, name: u.name, found: activeFound.size, points: discs.reduce((s, d) => s + d.points, 0) };
      }).sort((a, b) => b.found - a.found || b.points - a.points);
      assert.equal(board[0].id, bob.id);
      assert.equal(board[0].found, 2);
      assert.equal(board[0].points, 180);
      assert.equal(board[1].id, alice.id);
      assert.equal(board[1].found, 1);
      assert.equal(board[1].points, 150);
    });
  } finally {
    await env.stop().catch((err) => console.error('cleanup error:', err));
    const ok = summary();
    // Embedded Postgres installs exit hooks / keep-alive handles; exit explicitly once cleanup is done.
    process.exit(ok ? 0 : 1);
  }
})().catch((err) => {
  console.error('Test runner crashed:', err);
  process.exit(1);
});
