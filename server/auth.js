'use strict';

function getBearerToken(req) {
  const header = req && req.headers ? (req.headers.authorization || req.headers.Authorization) : null;
  if (!header || typeof header !== 'string') return null;
  const match = header.match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : null;
}

/**
 * Validates a Supabase access token by asking Supabase Auth who owns it.
 * Works with both legacy symmetric (HS256) and new asymmetric (ES256/RS256) JWT signing keys,
 * and also rejects revoked / disabled users.
 */
async function verifyUserToken(accessToken) {
  if (!accessToken || typeof accessToken !== 'string') return null;
  const baseUrl = String(process.env.SUPABASE_URL || '').replace(/\/+$/, '');
  const anonKey = process.env.SUPABASE_ANON_KEY;
  if (!baseUrl || !anonKey) {
    const err = new Error('Supabase auth is not configured');
    err.status = 503;
    err.code = 'auth_not_configured';
    throw err;
  }
  let response;
  try {
    response = await fetch(`${baseUrl}/auth/v1/user`, {
      method: 'GET',
      headers: {
        apikey: anonKey,
        Authorization: `Bearer ${accessToken}`,
        Accept: 'application/json'
      },
      signal: AbortSignal.timeout(8000)
    });
  } catch (err) {
    const e = new Error('Could not reach the authentication service');
    e.status = 503;
    e.code = 'auth_unreachable';
    throw e;
  }
  if (response.status === 401 || response.status === 403) return null;
  if (!response.ok) {
    const e = new Error(`Authentication service returned HTTP ${response.status}`);
    e.status = 503;
    e.code = 'auth_unavailable';
    throw e;
  }
  let user;
  try { user = await response.json(); } catch (_) { return null; }
  if (!user || typeof user.id !== 'string' || !/^[0-9a-f-]{36}$/i.test(user.id)) return null;
  return user;
}

module.exports = { getBearerToken, verifyUserToken };
