'use strict';

const { Pool } = require('pg');

let pool = null;

function isLocalConnection(connectionString) {
  if (/sslmode=disable/i.test(connectionString)) return true;
  if (/sslmode=require|sslmode=verify/i.test(connectionString)) return false;
  // Host part is everything between the last @ and the first : or /
  const hostMatch = connectionString.match(/@([^/:?]+)/);
  const host = hostMatch ? hostMatch[1].toLowerCase() : '';
  return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
}

function getPool() {
  if (pool) return pool;
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    const err = new Error('DATABASE_URL is not configured');
    err.status = 503;
    err.code = 'db_not_configured';
    throw err;
  }
  const useSsl = process.env.DATABASE_SSL === '0' ? false : !isLocalConnection(connectionString);
  pool = new Pool({
    connectionString,
    // Serverless-friendly defaults. Use the Supabase transaction pooler (port 6543) in production.
    max: Math.max(1, Number(process.env.DATABASE_POOL_MAX) || 1),
    idleTimeoutMillis: 10000,
    connectionTimeoutMillis: 8000,
    allowExitOnIdle: true,
    ssl: useSsl ? { rejectUnauthorized: false } : false
  });
  pool.on('error', (err) => {
    console.error('[db] idle client error:', err && err.message);
  });
  return pool;
}

async function withTransaction(fn) {
  const client = await getPool().connect();
  try {
    await client.query('begin');
    const result = await fn(client);
    await client.query('commit');
    return result;
  } catch (err) {
    try { await client.query('rollback'); } catch (_) { /* ignore */ }
    throw err;
  } finally {
    client.release();
  }
}

async function ensureProfile(client, user) {
  const meta = (user && user.user_metadata) || {};
  const rawName = meta.full_name || meta.name || '';
  const email = String((user && user.email) || '').trim().toLowerCase();
  const fallbackName = email ? email.split('@')[0] : 'Explorer';
  const name = String(rawName || fallbackName).trim().slice(0, 100) || 'Explorer';
  await client.query(
    `insert into public.profiles (id, email, full_name)
     values ($1, $2, $3)
     on conflict (id) do update set email = excluded.email`,
    [user.id, email, name]
  );
}

module.exports = { getPool, withTransaction, ensureProfile, isLocalConnection };
