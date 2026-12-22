'use strict';

const crypto = require('crypto');

const SCRYPT_PARAMS = { N: 16384, r: 8, p: 1, keylen: 64, maxmem: 64 * 1024 * 1024 };
const HASH_PREFIX = 'scrypt';

function hashPassphrase(passphrase) {
  const salt = crypto.randomBytes(16);
  const derived = crypto.scryptSync(String(passphrase), salt, SCRYPT_PARAMS.keylen, SCRYPT_PARAMS);
  return `${HASH_PREFIX}$${salt.toString('hex')}$${derived.toString('hex')}`;
}

function verifyPassphrase(passphrase, storedHash) {
  if (typeof storedHash !== 'string' || typeof passphrase !== 'string') return false;
  const parts = storedHash.split('$');
  if (parts.length !== 3 || parts[0] !== HASH_PREFIX) return false;
  const salt = Buffer.from(parts[1], 'hex');
  const expected = Buffer.from(parts[2], 'hex');
  if (salt.length < 8 || expected.length !== SCRYPT_PARAMS.keylen) return false;
  let derived;
  try {
    derived = crypto.scryptSync(passphrase, salt, SCRYPT_PARAMS.keylen, SCRYPT_PARAMS);
  } catch (_) {
    return false;
  }
  return derived.length === expected.length && crypto.timingSafeEqual(derived, expected);
}

function adminTtlSeconds() {
  const n = Number(process.env.ADMIN_SESSION_TTL_SECONDS);
  return Number.isFinite(n) && n >= 300 && n <= 86400 ? Math.floor(n) : 7200;
}

function getAdminSecret() {
  const secret = process.env.ADMIN_SESSION_SECRET;
  if (typeof secret !== 'string' || secret.length < 16) {
    const err = new Error('Admin session signing secret is not configured');
    err.status = 503;
    err.code = 'admin_not_configured';
    throw err;
  }
  return secret;
}

function signAdminToken(nowMs = Date.now()) {
  const secret = getAdminSecret();
  const iat = Math.floor(nowMs / 1000);
  const exp = iat + adminTtlSeconds();
  const payload = Buffer.from(JSON.stringify({ role: 'admin', iat, exp }), 'utf8').toString('base64url');
  const signature = crypto.createHmac('sha256', secret).update(payload).digest('base64url');
  return { token: `${payload}.${signature}`, expiresAt: new Date(exp * 1000).toISOString(), expiresInSeconds: exp - iat };
}

function verifyAdminToken(token, nowMs = Date.now()) {
  if (typeof token !== 'string') return false;
  const secret = process.env.ADMIN_SESSION_SECRET;
  if (typeof secret !== 'string' || secret.length < 16) return false;
  const parts = token.split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1]) return false;
  const expected = crypto.createHmac('sha256', secret).update(parts[0]).digest('base64url');
  const a = Buffer.from(parts[1]);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return false;
  let payload;
  try {
    payload = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
  } catch (_) {
    return false;
  }
  if (!payload || payload.role !== 'admin' || typeof payload.exp !== 'number') return false;
  return payload.exp * 1000 > nowMs;
}

function verifyAdminPassphrase(passphrase) {
  const stored = process.env.ADMIN_PASSPHRASE_HASH;
  if (typeof stored !== 'string' || !stored.trim()) {
    const err = new Error('Admin passphrase hash is not configured');
    err.status = 503;
    err.code = 'admin_not_configured';
    throw err;
  }
  return verifyPassphrase(String(passphrase || ''), stored.trim());
}

function getAdminTokenFromRequest(req) {
  const headers = (req && req.headers) || {};
  const headerToken = headers['x-admin-token'];
  if (typeof headerToken === 'string' && headerToken.trim()) return headerToken.trim();
  const auth = headers.authorization || headers.Authorization;
  if (typeof auth === 'string') {
    const match = auth.match(/^Bearer\s+(.+)$/i);
    if (match) return match[1].trim();
  }
  return null;
}

function isAdminAuthorized(req) {
  return verifyAdminToken(getAdminTokenFromRequest(req));
}

module.exports = {
  hashPassphrase,
  verifyPassphrase,
  signAdminToken,
  verifyAdminToken,
  verifyAdminPassphrase,
  getAdminTokenFromRequest,
  isAdminAuthorized,
  adminTtlSeconds
};
