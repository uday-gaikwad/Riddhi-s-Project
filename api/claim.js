'use strict';

const { sendJson, methodNotAllowed, readJson, handleError } = require('../server/http');
const { getBearerToken, verifyUserToken } = require('../server/auth');
const { getPool, ensureProfile } = require('../server/db');
const { toTreasure, toDiscovery } = require('../server/serialize');

module.exports = async function handler(req, res) {
  if (req.method !== 'POST') return methodNotAllowed(res, ['POST']);
  try {
    const token = getBearerToken(req);
    if (!token) {
      return sendJson(res, 401, { ok: false, error: 'unauthorized', code: 'missing_token', message: 'Please log in as a student first.' });
    }
    const user = await verifyUserToken(token);
    if (!user) {
      return sendJson(res, 401, { ok: false, error: 'unauthorized', code: 'invalid_token', message: 'Your session has expired. Please log in again.' });
    }

    const body = await readJson(req);
    const treasureId = typeof body.treasureId === 'string' ? body.treasureId.trim().toUpperCase() : '';
    if (!treasureId || treasureId.length > 64) {
      return sendJson(res, 400, { ok: false, error: 'bad_request', code: 'invalid_treasure_id', message: 'A valid treasureId is required.' });
    }

    const pool = getPool();
    // Guarantees a profile row even if the auth trigger was not installed.
    await ensureProfile(pool, user);

    // Points are NEVER taken from the client: public.claim_treasure reads them from the treasures table
    // and relies on the UNIQUE (user_id, treasure_id) constraint for atomic duplicate protection.
    const { rows } = await pool.query('select public.claim_treasure($1, $2) as result', [user.id, treasureId]);
    let result = rows[0] && rows[0].result;
    if (typeof result === 'string') {
      try { result = JSON.parse(result); } catch (_) { result = null; }
    }
    if (!result || typeof result !== 'object') {
      console.error('[claim] unexpected RPC result:', rows[0]);
      return sendJson(res, 500, { ok: false, error: 'internal_error', message: 'Could not verify that claim. Please try again.' });
    }

    switch (result.code) {
      case 'claimed':
        return sendJson(res, 200, {
          ok: true,
          code: 'claimed',
          treasure: toTreasure(result.treasure),
          record: toDiscovery(result.record)
        });
      case 'already_claimed':
        return sendJson(res, 409, {
          ok: false,
          code: 'already_claimed',
          treasure: toTreasure(result.treasure),
          message: 'This treasure has already been claimed by your account.'
        });
      case 'treasure_not_found':
        return sendJson(res, 404, {
          ok: false,
          code: 'treasure_not_found',
          message: 'No treasure found here. Keep exploring!'
        });
      case 'profile_not_found':
        return sendJson(res, 409, { ok: false, code: 'profile_not_found', message: 'Student profile is not ready yet. Please log in again.' });
      default:
        console.error('[claim] unexpected claim code:', result.code);
        return sendJson(res, 500, { ok: false, code: 'internal_error', message: 'Could not verify that claim. Please try again.' });
    }
  } catch (err) {
    return handleError(res, err);
  }
};
