'use strict';

const { sendJson, methodNotAllowed, readJson, handleError } = require('../../server/http');
const { verifyAdminPassphrase, signAdminToken } = require('../../server/admin');
const { checkRateLimit, recordFailure, resetAttempts, clientKey } = require('../../server/rateLimit');

module.exports = async function handler(req, res) {
  if (req.method !== 'POST') return methodNotAllowed(res, ['POST']);
  try {
    const key = `admin-login:${clientKey(req)}`;
    const limit = checkRateLimit(key);
    if (!limit.allowed) {
      res.setHeader('Retry-After', String(limit.retryAfterSeconds));
      return sendJson(res, 429, { ok: false, error: 'rate_limited', message: 'Too many admin login attempts. Please wait and try again.' });
    }

    const body = await readJson(req);
    const passphrase = typeof body.passphrase === 'string' ? body.passphrase : '';
    if (!passphrase || passphrase.length > 256) {
      return sendJson(res, 400, { ok: false, error: 'bad_request', message: 'Passphrase is required.' });
    }
    if (!verifyAdminPassphrase(passphrase)) {
      recordFailure(key);
      return sendJson(res, 401, { ok: false, error: 'invalid_passphrase', message: 'Incorrect administrator passphrase.' });
    }
    resetAttempts(key);
    const signed = signAdminToken();
    return sendJson(res, 200, { ok: true, token: signed.token, expiresAt: signed.expiresAt, expiresInSeconds: signed.expiresInSeconds });
  } catch (err) {
    return handleError(res, err);
  }
};
