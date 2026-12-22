'use strict';

const { sendJson, methodNotAllowed, readJson, handleError } = require('../../server/http');
const { isAdminAuthorized } = require('../../server/admin');
const { getPool, withTransaction } = require('../../server/db');
const { toTreasure } = require('../../server/serialize');

const MAX_DATA_URL_LENGTH = 1600000;
const HEX_COLOR = /^#[0-9a-fA-F]{3,8}$/;

function validateTreasure(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { error: 'Treasure payload is required.' };
  }
  const id = String(input.id || '').trim().toUpperCase();
  if (!/^[A-Z0-9][A-Z0-9_-]{1,31}$/.test(id)) {
    return { error: 'Treasure ID must be 2-32 characters using letters, numbers, hyphen or underscore.' };
  }
  const name = String(input.name || '').trim();
  const location = String(input.location || '').trim();
  const message = String(input.message || '').trim();
  if (!name || name.length > 120) return { error: 'Treasure name is required (max 120 characters).' };
  if (!location || location.length > 120) return { error: 'Treasure location is required (max 120 characters).' };
  if (!message || message.length > 500) return { error: 'Treasure message is required (max 500 characters).' };
  const points = Number(input.points);
  if (!Number.isInteger(points) || points < 10 || points > 5000) {
    return { error: 'Points must be a whole number between 10 and 5000.' };
  }
  const markerDataUrl = typeof input.markerDataUrl === 'string' ? input.markerDataUrl : '';
  const treasureImageUrl = typeof input.treasureImageUrl === 'string' ? input.treasureImageUrl : '';
  if (!markerDataUrl.startsWith('data:image/') || markerDataUrl.length > MAX_DATA_URL_LENGTH) {
    return { error: 'Marker image must be an image data URL under 1.6 MB.' };
  }
  if (!treasureImageUrl.startsWith('data:image/') || treasureImageUrl.length > MAX_DATA_URL_LENGTH) {
    return { error: 'Treasure image must be an image data URL under 1.6 MB.' };
  }
  const color = typeof input.color === 'string' && HEX_COLOR.test(input.color) ? input.color : null;
  const accent = typeof input.accent === 'string' && HEX_COLOR.test(input.accent) ? input.accent : null;
  const symbol = typeof input.symbol === 'string' && input.symbol.trim() ? input.symbol.trim().slice(0, 16) : null;
  return {
    value: {
      id, name, location, message, points,
      active: input.active === undefined ? true : Boolean(input.active),
      markerDataUrl, treasureImageUrl, color, accent, symbol
    }
  };
}

function statusForDbError(err) {
  if (err && err.code === '23505') return 409;
  return 500;
}

module.exports = async function handler(req, res) {
  if (req.method !== 'POST') return methodNotAllowed(res, ['POST']);
  try {
    if (!isAdminAuthorized(req)) {
      return sendJson(res, 401, { ok: false, error: 'admin_unauthorized', message: 'Admin session is missing or has expired.' });
    }
    const body = await readJson(req);
    const action = String(body.action || '').toLowerCase();
    const pool = getPool();

    if (action === 'create') {
      const checked = validateTreasure(body.treasure);
      if (checked.error) return sendJson(res, 400, { ok: false, error: 'bad_request', message: checked.error });
      const t = checked.value;
      try {
        const { rows } = await pool.query(
          `insert into public.treasures (id, name, location, message, points, active, marker_data_url, treasure_image_url, color, accent, symbol)
           values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
           returning *`,
          [t.id, t.name, t.location, t.message, t.points, t.active, t.markerDataUrl, t.treasureImageUrl, t.color, t.accent, t.symbol]
        );
        return sendJson(res, 201, { ok: true, treasure: toTreasure(rows[0]) });
      } catch (err) {
        if (err && err.code === '23505') {
          return sendJson(res, 409, { ok: false, error: 'treasure_exists', message: `Treasure ID "${t.id}" already exists.` });
        }
        throw err;
      }
    }

    if (action === 'create_many') {
      const list = Array.isArray(body.treasures) ? body.treasures : [];
      if (!list.length || list.length > 50) {
        return sendJson(res, 400, { ok: false, error: 'bad_request', message: 'Provide between 1 and 50 treasures.' });
      }
      const validated = [];
      const seen = new Set();
      for (const item of list) {
        const checked = validateTreasure(item);
        if (checked.error) return sendJson(res, 400, { ok: false, error: 'bad_request', message: checked.error });
        if (seen.has(checked.value.id)) return sendJson(res, 400, { ok: false, error: 'bad_request', message: `Duplicate treasure ID "${checked.value.id}" in request.` });
        seen.add(checked.value.id);
        validated.push(checked.value);
      }
      const inserted = await withTransaction(async (client) => {
        let count = 0;
        for (const t of validated) {
          const r = await client.query(
            `insert into public.treasures (id, name, location, message, points, active, marker_data_url, treasure_image_url, color, accent, symbol)
             values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
             on conflict (id) do nothing`,
            [t.id, t.name, t.location, t.message, t.points, t.active, t.markerDataUrl, t.treasureImageUrl, t.color, t.accent, t.symbol]
          );
          count += r.rowCount;
        }
        return count;
      });
      return sendJson(res, 201, { ok: true, inserted, skipped: validated.length - inserted });
    }

    if (action === 'update') {
      const checked = validateTreasure(body.treasure);
      if (checked.error) return sendJson(res, 400, { ok: false, error: 'bad_request', message: checked.error });
      const t = checked.value;
      const { rows } = await pool.query(
        `update public.treasures
            set name = $2, location = $3, message = $4, points = $5, active = $6,
                marker_data_url = $7, treasure_image_url = $8,
                color = coalesce($9, color), accent = coalesce($10, accent), symbol = coalesce($11, symbol),
                updated_at = now()
          where id = $1 and deleted_at is null
          returning *`,
        [t.id, t.name, t.location, t.message, t.points, t.active, t.markerDataUrl, t.treasureImageUrl, t.color, t.accent, t.symbol]
      );
      if (!rows.length) return sendJson(res, 404, { ok: false, error: 'not_found', message: `Treasure "${t.id}" was not found.` });
      return sendJson(res, 200, { ok: true, treasure: toTreasure(rows[0]) });
    }

    if (action === 'toggle') {
      const id = String(body.id || '').trim().toUpperCase();
      if (!id) return sendJson(res, 400, { ok: false, error: 'bad_request', message: 'Treasure id is required.' });
      const { rows } = await pool.query(
        `update public.treasures set active = not active, updated_at = now()
          where id = $1 and deleted_at is null returning *`,
        [id]
      );
      if (!rows.length) return sendJson(res, 404, { ok: false, error: 'not_found', message: `Treasure "${id}" was not found.` });
      return sendJson(res, 200, { ok: true, treasure: toTreasure(rows[0]) });
    }

    if (action === 'delete') {
      const id = String(body.id || '').trim().toUpperCase();
      if (!id) return sendJson(res, 400, { ok: false, error: 'bad_request', message: 'Treasure id is required.' });
      // Soft delete: removes the marker from the hunt but preserves historical discovery logs.
      const { rows } = await pool.query(
        `update public.treasures set active = false, deleted_at = now(), updated_at = now()
          where id = $1 and deleted_at is null returning id`,
        [id]
      );
      if (!rows.length) return sendJson(res, 404, { ok: false, error: 'not_found', message: `Treasure "${id}" was not found.` });
      return sendJson(res, 200, { ok: true, deletedId: id });
    }

    return sendJson(res, 400, { ok: false, error: 'bad_request', message: 'Unknown action. Use create, create_many, update, toggle or delete.' });
  } catch (err) {
    if (err && err.code === '23505') {
      return sendJson(res, 409, { ok: false, error: 'treasure_exists', message: 'That treasure ID already exists.' });
    }
    return handleError(res, err);
  }
};
