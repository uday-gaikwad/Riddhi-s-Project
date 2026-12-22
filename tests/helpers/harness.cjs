'use strict';

/**
 * Local test harness for the multi-device Treasure Hunt.
 * - Starts a real embedded PostgreSQL server (downloads binaries on first run)
 * - Applies the production SQL migration
 * - Starts a small local HTTP server that serves index.html and routes /api/* to
 *   the exact same Vercel Serverless Function handlers used in deployment
 * - Optionally starts a fake Supabase GoTrue-compatible auth server so the real
 *   Supabase JS client in the browser can sign up / log in / refresh / sign out
 *
 * Nothing here touches production Vercel or a cloud Supabase project.
 */

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const crypto = require('node:crypto');
const { Client } = require('pg');
const { hashPassphrase } = require('../../server/admin');

const ROOT = path.resolve(__dirname, '..', '..');
const TMP_ROOT = path.join(ROOT, 'tests', '.tmp');

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitForHttp(url, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  let lastErr;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.status < 500) return;
    } catch (err) { lastErr = err; }
    await sleep(100);
  }
  throw new Error(`Timed out waiting for ${url}: ${lastErr ? lastErr.message : 'no response'}`);
}

function createFakeGoTrue({ pool, port }) {
  const users = new Map(); // email -> { id, email, password, name, createdAt }
  const accessTokens = new Map(); // token -> { userId, expiresAt }
  const refreshTokens = new Map(); // token -> userId
  const usersById = new Map();

  function publicUser(u) {
    return {
      id: u.id,
      aud: 'authenticated',
      role: 'authenticated',
      email: u.email,
      email_confirmed_at: new Date().toISOString(),
      phone: '',
      confirmed_at: new Date().toISOString(),
      last_sign_in_at: new Date().toISOString(),
      app_metadata: { provider: 'email', providers: ['email'] },
      user_metadata: { full_name: u.name },
      identities: [{ id: u.id, user_id: u.id, identity_data: { email: u.email, sub: u.id }, provider: 'email' }],
      created_at: u.createdAt,
      updated_at: u.createdAt,
      is_anonymous: false
    };
  }

  function issueSession(u) {
    const access = 'at_' + crypto.randomBytes(24).toString('hex');
    const refresh = 'rt_' + crypto.randomBytes(24).toString('hex');
    const expiresIn = 3600;
    const expiresAt = Math.floor(Date.now() / 1000) + expiresIn;
    accessTokens.set(access, { userId: u.id, expiresAt });
    refreshTokens.set(refresh, u.id);
    return {
      access_token: access,
      token_type: 'bearer',
      expires_in: expiresIn,
      expires_at: expiresAt,
      refresh_token: refresh,
      user: publicUser(u)
    };
  }

  function readBody(req) {
    return new Promise((resolve) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        if (!raw) return resolve({});
        try { resolve(JSON.parse(raw)); } catch (_) { resolve({}); }
      });
    });
  }

  function send(res, status, payload) {
    res.statusCode = status;
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Headers', 'authorization, x-client-info, apikey, content-type, x-supabase-api-version, accept, accept-profile, content-profile, prefer, range, x-supabase-client-platform, x-supabase-client-platform-version, x-supabase-client-runtime, x-supabase-client-runtime-version');
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,DELETE,OPTIONS');
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.end(payload === undefined ? '' : JSON.stringify(payload));
  }

  function validUserFromAuth(req) {
    const header = String(req.headers.authorization || '');
    const m = header.match(/^Bearer\s+(.+)$/i);
    if (!m) return null;
    const entry = accessTokens.get(m[1].trim());
    if (!entry) return null;
    if (entry.expiresAt * 1000 < Date.now()) return null;
    return usersById.get(entry.userId) || null;
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, `http://127.0.0.1:${port}`);
      if (req.method === 'OPTIONS') return send(res, 204);
      const p = url.pathname.replace(/^\/auth\/v1/, '');

      if (req.method === 'GET' && p === '/user') {
        const u = validUserFromAuth(req);
        if (!u) return send(res, 401, { code: 401, msg: 'invalid JWT: unable to parse or verify signature' });
        return send(res, 200, publicUser(u));
      }

      if (req.method === 'POST' && p === '/signup') {
        const body = await readBody(req);
        const email = String(body.email || '').trim().toLowerCase();
        const password = String(body.password || '');
        const name = String((body.data && body.data.full_name) || '').trim() || email.split('@')[0];
        if (!email || !email.includes('@')) return send(res, 400, { code: 400, msg: 'Unable to validate email address: invalid format', error_code: 'validation_failed' });
        if (password.length < 6) return send(res, 422, { code: 422, msg: 'Password should be at least 6 characters.', error_code: 'weak_password' });
        if (users.has(email)) return send(res, 422, { code: 422, msg: 'User already registered', error_code: 'user_already_exists' });
        const id = crypto.randomUUID();
        const createdAt = new Date().toISOString();
        // Insert into auth.users exactly like Supabase does; the migration trigger creates the profile.
        await pool.query(
          'insert into auth.users (id, email, raw_user_meta_data, created_at) values ($1, $2, $3::jsonb, $4)',
          [id, email, JSON.stringify({ full_name: name }), createdAt]
        );
        const u = { id, email, password, name, createdAt };
        users.set(email, u);
        usersById.set(id, u);
        return send(res, 200, issueSession(u));
      }

      if (req.method === 'POST' && p === '/token') {
        const grantType = url.searchParams.get('grant_type');
        const body = await readBody(req);
        if (grantType === 'password') {
          const email = String(body.email || '').trim().toLowerCase();
          const u = users.get(email);
          if (!u || u.password !== String(body.password || '')) {
            return send(res, 400, { code: 400, error_code: 'invalid_credentials', msg: 'Invalid login credentials' });
          }
          return send(res, 200, issueSession(u));
        }
        if (grantType === 'refresh_token') {
          const userId = refreshTokens.get(String(body.refresh_token || ''));
          const u = userId ? usersById.get(userId) : null;
          if (!u) return send(res, 400, { code: 400, error_code: 'invalid_grant', msg: 'Invalid Refresh Token' });
          refreshTokens.delete(String(body.refresh_token || ''));
          return send(res, 200, issueSession(u));
        }
        return send(res, 400, { code: 400, msg: 'unsupported_grant_type' });
      }

      if (req.method === 'POST' && p === '/logout') {
        const u = validUserFromAuth(req);
        if (u) {
          for (const [k, v] of accessTokens) if (v.userId === u.id) accessTokens.delete(k);
          for (const [k, v] of refreshTokens) if (v === u.id) refreshTokens.delete(k);
        }
        return send(res, 204);
      }

      return send(res, 404, { code: 404, msg: 'not found' });
    } catch (err) {
      console.error('[fake-gotrue] error:', err);
      return send(res, 500, { code: 500, msg: 'internal error' });
    }
  });

  return server;
}

function createAppServer({ rootDir = ROOT } = {}) {
  const routes = {
    '/api/config': require('../../api/config.js'),
    '/api/state': require('../../api/state.js'),
    '/api/claim': require('../../api/claim.js'),
    '/api/admin/login': require('../../api/admin/login.js'),
    '/api/admin/state': require('../../api/admin/state.js'),
    '/api/admin/treasures': require('../../api/admin/treasures.js'),
    '/api/admin/settings': require('../../api/admin/settings.js')
  };
  // Also verify the +api directory contents are all mapped, so a new endpoint can't silently be missing from tests.
  const apiDir = path.join(rootDir, 'api');
  const discovered = [];
  (function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith('.js')) discovered.push('/' + path.relative(rootDir, full).replace(/\\/g, '/').replace(/\.js$/, ''));
    }
  })(apiDir);
  for (const route of discovered) {
    if (!routes[route]) throw new Error(`API route ${route} is not wired into the local test server`);
  }

  return http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      const pathname = url.pathname;
      if (routes[pathname]) {
        await routes[pathname](req, res);
        return;
      }
      if (pathname.startsWith('/api/')) {
        res.statusCode = 404;
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.end(JSON.stringify({ error: 'not_found' }));
        return;
      }
      if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
        const html = fs.readFileSync(path.join(rootDir, 'index.html'));
        res.statusCode = 200;
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.setHeader('Cache-Control', 'no-store');
        res.end(html);
        return;
      }
      res.statusCode = 404;
      res.end('Not found');
    } catch (err) {
      console.error('[app-server] unhandled error:', err);
      if (!res.headersSent) {
        res.statusCode = 500;
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.end(JSON.stringify({ error: 'internal_error' }));
      }
    }
  });
}

/**
 * @param {object} options
 * @param {boolean} [options.cloud=true] configure fake Supabase Auth so the app runs in cloud mode
 * @param {string} [options.name='test'] unique temp folder name for the Postgres data directory
 * @param {number} [options.poolMax=5] max Postgres connections (allow real concurrent claims)
 */
async function startTestEnv({ cloud = true, name = 'test', poolMax = 5, adminPassphrase = 'RiddhiTestAdminPassphrase!' } = {}) {
  fs.mkdirSync(TMP_ROOT, { recursive: true });
  const dataDir = path.join(TMP_ROOT, `pgdata-${name}`);
  fs.rmSync(dataDir, { recursive: true, force: true });

  const pgPort = await getFreePort();
  const { default: EmbeddedPostgres } = await import('embedded-postgres');
  const pg = new EmbeddedPostgres({
    databaseDir: dataDir,
    user: 'postgres',
    password: 'postgres',
    port: pgPort,
    persistent: false,
    autoRehydrateSymlinks: true,
    onLog: () => {},
    onError: () => {}
  });
  await pg.initialise();
  await pg.start();

  const databaseUrl = `postgresql://postgres:postgres@127.0.0.1:${pgPort}/postgres`;
  const setupClient = new Client({ connectionString: databaseUrl });
  await setupClient.connect();

  // Minimal Supabase-like auth schema for local Postgres (Supabase provides the real one in the cloud).
  await setupClient.query(`
    create schema if not exists auth;
    create table if not exists auth.users (
      id uuid primary key,
      email text,
      raw_user_meta_data jsonb not null default '{}'::jsonb,
      created_at timestamptz not null default now()
    );
    do $$
    begin
      if not exists (select 1 from pg_roles where rolname = 'anon') then create role anon nologin; end if;
      if not exists (select 1 from pg_roles where rolname = 'authenticated') then create role authenticated nologin; end if;
      if not exists (select 1 from pg_roles where rolname = 'service_role') then create role service_role nologin bypassrls; end if;
    end $$;
  `);

  const migrationsDir = path.join(ROOT, 'supabase', 'migrations');
  const migrationFiles = fs.readdirSync(migrationsDir).filter((f) => f.endsWith('.sql')).sort();
  for (const file of migrationFiles) {
    await setupClient.query(fs.readFileSync(path.join(migrationsDir, file), 'utf8'));
  }
  await setupClient.end();

  const pool = new (require('pg').Pool)({ connectionString: databaseUrl, max: poolMax });

  // Environment for the API handlers (server-only secrets live only in this process).
  process.env.DATABASE_URL = databaseUrl;
  process.env.DATABASE_SSL = '0';
  process.env.DATABASE_POOL_MAX = String(poolMax);
  process.env.ADMIN_PASSPHRASE_HASH = hashPassphrase(adminPassphrase);
  process.env.ADMIN_SESSION_SECRET = crypto.randomBytes(32).toString('hex');
  process.env.ADMIN_SESSION_TTL_SECONDS = '3600';

  let gotrueServer = null;
  let gotrueUrl = null;
  if (cloud) {
    const gotruePort = await getFreePort();
    gotrueServer = createFakeGoTrue({ pool, port: gotruePort });
    await new Promise((resolve, reject) => {
      gotrueServer.once('error', reject);
      gotrueServer.listen(gotruePort, '127.0.0.1', resolve);
    });
    gotrueUrl = `http://127.0.0.1:${gotruePort}`;
    process.env.SUPABASE_URL = gotrueUrl;
    process.env.SUPABASE_ANON_KEY = 'local-test-anon-key';
  } else {
    delete process.env.SUPABASE_URL;
    delete process.env.SUPABASE_ANON_KEY;
  }

  const appServer = createAppServer();
  await new Promise((resolve, reject) => {
    appServer.once('error', reject);
    appServer.listen(0, '127.0.0.1', resolve);
  });
  const appPort = appServer.address().port;
  const appUrl = `http://127.0.0.1:${appPort}`;
  if (gotrueUrl) await waitForHttp(`${gotrueUrl}/auth/v1/user`);

  async function signUp(email, password, fullName) {
    const res = await fetch(`${gotrueUrl}/auth/v1/signup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', apikey: 'local-test-anon-key' },
      body: JSON.stringify({ email, password, data: { full_name: fullName } })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.msg || `signup failed: ${res.status}`);
    return data; // session-like object with access_token + user
  }

  async function login(email, password) {
    const res = await fetch(`${gotrueUrl}/auth/v1/token?grant_type=password`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', apikey: 'local-test-anon-key' },
      body: JSON.stringify({ email, password })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.msg || `login failed: ${res.status}`);
    return data;
  }

  async function stop() {
    const closeServer = (srv) => new Promise((resolve) => {
      if (!srv) return resolve();
      if (typeof srv.closeAllConnections === 'function') srv.closeAllConnections();
      srv.close(() => resolve());
    });
    await closeServer(appServer);
    await closeServer(gotrueServer);
    await pool.end().catch(() => {});
    await pg.stop().catch(() => {});
    fs.rmSync(dataDir, { recursive: true, force: true });
  }

  return { pg, pool, databaseUrl, appUrl, gotrueUrl, signUp, login, adminPassphrase, stop };
}

/** Small sequential test runner with clear PASS/FAIL output. */
function createRunner() {
  const results = [];
  async function test(name, fn) {
    const started = Date.now();
    try {
      await fn();
      results.push({ name, ok: true });
      console.log(`PASS  ${name} (${Date.now() - started}ms)`);
    } catch (err) {
      results.push({ name, ok: false, err });
      console.log(`FAIL  ${name}`);
      console.log(`      ${String(err && err.stack ? err.stack : err).split('\n').slice(0, 6).join('\n      ')}`);
    }
  }
  function summary() {
    const failed = results.filter((r) => !r.ok);
    console.log(`\n${results.length - failed.length}/${results.length} tests passed`);
    if (failed.length) {
      console.log('Failed tests:\n' + failed.map((f) => ' - ' + f.name).join('\n'));
      process.exitCode = 1;
    }
    return failed.length === 0;
  }
  return { test, summary };
}

module.exports = { startTestEnv, createRunner, sleep, waitForHttp, ROOT };
