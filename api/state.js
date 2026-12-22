'use strict';

const { sendJson, methodNotAllowed, handleError } = require('../server/http');
const { getBearerToken, verifyUserToken } = require('../server/auth');
const { getPool, ensureProfile } = require('../server/db');
const { loadSnapshot } = require('../server/snapshot');

module.exports = async function handler(req, res) {
  if (req.method !== 'GET') return methodNotAllowed(res, ['GET']);
  try {
    let user = null;
    const token = getBearerToken(req);
    if (token) {
      user = await verifyUserToken(token);
      if (!user) {
        return sendJson(res, 401, { error: 'unauthorized', code: 'invalid_token', message: 'Your session is invalid or has expired.' });
      }
      await ensureProfile(getPool(), user);
    }
    const snapshot = await loadSnapshot({ userId: user ? user.id : null });
    return sendJson(res, 200, snapshot);
  } catch (err) {
    return handleError(res, err);
  }
};
