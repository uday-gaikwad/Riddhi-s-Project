'use strict';

const { getPool } = require('./db');
const { toUser, toDiscovery, toTreasure, toTreasureMarkerOnly, toPublicSettings } = require('./serialize');

/**
 * Builds the authoritative game snapshot.
 * - admin=true : every non-deleted treasure with full details (used by the admin dashboard)
 * - student    : active treasures; marker image for all, full details only for treasures the
 *                student already discovered (so unrevealed names/locations are not leaked)
 * - anonymous  : active treasures with marker images only; public leaderboard data
 */
async function loadSnapshot({ userId = null, admin = false } = {}) {
  const pool = getPool();
  const [settingsRes, profilesRes, discoveriesRes, treasuresRes] = await Promise.all([
    pool.query('select event_title, event_started_at from public.game_settings where id = true limit 1'),
    pool.query('select id, email, full_name, created_at from public.profiles order by created_at asc, id asc'),
    pool.query('select user_id, treasure_id, points, discovered_at from public.discoveries order by discovered_at desc, id desc'),
    pool.query('select * from public.treasures where deleted_at is null order by created_at asc, id asc')
  ]);

  const settings = toPublicSettings(settingsRes.rows[0]);
  const users = profilesRes.rows.map(toUser);
  const discoveries = discoveriesRes.rows.map(toDiscovery);
  const me = userId ? (users.find((u) => u.id === userId) || null) : null;

  let treasures;
  if (admin) {
    treasures = treasuresRes.rows.map(toTreasure);
  } else {
    const foundIds = new Set();
    if (userId) {
      for (const d of discoveries) {
        if (d.userId === userId) foundIds.add(d.treasureId);
      }
    }
    treasures = treasuresRes.rows
      .filter((row) => row.active === true)
      .map((row) => (foundIds.has(row.id) ? toTreasure(row) : toTreasureMarkerOnly(row)));
  }

  return {
    eventTitle: settings.eventTitle,
    eventStartedAt: settings.eventStartedAt,
    treasures,
    users,
    // Anonymous callers only receive what the public leaderboard needs.
    discoveries,
    me,
    serverTime: new Date().toISOString()
  };
}

module.exports = { loadSnapshot };
