'use strict';

const { sendJson, methodNotAllowed, readJson, handleError } = require('../../server/http');
const { isAdminAuthorized } = require('../../server/admin');
const { getPool, withTransaction } = require('../../server/db');

module.exports = async function handler(req, res) {
  if (req.method !== 'POST') return methodNotAllowed(res, ['POST']);
  try {
    if (!isAdminAuthorized(req)) {
      return sendJson(res, 401, { ok: false, error: 'admin_unauthorized', message: 'Admin session is missing or has expired.' });
    }
    const body = await readJson(req);
    const action = String(body.action || '').toLowerCase();
    const pool = getPool();

    if (action === 'reset') {
      const settings = await withTransaction(async (client) => {
        await client.query('delete from public.discoveries');
        const { rows } = await client.query(
          `update public.game_settings
              set event_started_at = now(), updated_at = now()
            where id = true
            returning event_title, event_started_at`,
          []
        );
        return rows[0] || null;
      });
      return sendJson(res, 200, {
        ok: true,
        reset: true,
        eventTitle: settings ? settings.event_title : 'Annual Campus Treasure Hunt 2026',
        eventStartedAt: settings && settings.event_started_at
          ? new Date(settings.event_started_at).toISOString()
          : new Date().toISOString()
      });
    }

    const eventTitle = typeof body.eventTitle === 'string' ? body.eventTitle.trim() : '';
    if (!eventTitle || eventTitle.length > 120) {
      return sendJson(res, 400, { ok: false, error: 'bad_request', message: 'Event title is required (max 120 characters).' });
    }
    const { rows } = await pool.query(
      `update public.game_settings set event_title = $1, updated_at = now() where id = true returning event_title, event_started_at`,
      [eventTitle]
    );
    if (!rows.length) {
      return sendJson(res, 500, { ok: false, error: 'internal_error', message: 'Game settings row is missing. Run the database migration.' });
    }
    return sendJson(res, 200, {
      ok: true,
      eventTitle: rows[0].event_title,
      eventStartedAt: rows[0].event_started_at ? new Date(rows[0].event_started_at).toISOString() : new Date().toISOString()
    });
  } catch (err) {
    return handleError(res, err);
  }
};
