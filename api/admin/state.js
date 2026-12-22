'use strict';

const { sendJson, methodNotAllowed, handleError } = require('../../server/http');
const { isAdminAuthorized } = require('../../server/admin');
const { loadSnapshot } = require('../../server/snapshot');

module.exports = async function handler(req, res) {
  if (req.method !== 'GET') return methodNotAllowed(res, ['GET']);
  try {
    if (!isAdminAuthorized(req)) {
      return sendJson(res, 401, { ok: false, error: 'admin_unauthorized', message: 'Admin session is missing or has expired.' });
    }
    const snapshot = await loadSnapshot({ admin: true });
    return sendJson(res, 200, snapshot);
  } catch (err) {
    return handleError(res, err);
  }
};
