'use strict';

function toUser(row) {
  return {
    id: row.id,
    name: row.full_name,
    email: row.email,
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at
  };
}

function toDiscovery(row) {
  return {
    userId: row.user_id,
    treasureId: row.treasure_id,
    points: Number(row.points),
    discoveredAt: row.discovered_at instanceof Date ? row.discovered_at.toISOString() : row.discovered_at
  };
}

function toTreasure(row) {
  const out = {
    id: row.id,
    name: row.name,
    location: row.location,
    message: row.message,
    points: Number(row.points),
    active: Boolean(row.active),
    markerDataUrl: row.marker_data_url,
    treasureImageUrl: row.treasure_image_url,
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at
  };
  if (row.color) out.color = row.color;
  if (row.accent) out.accent = row.accent;
  if (row.symbol) out.symbol = row.symbol;
  return out;
}

/** Marker-only view for treasures the current student has not discovered yet. */
function toTreasureMarkerOnly(row) {
  return { id: row.id, active: Boolean(row.active), markerDataUrl: row.marker_data_url };
}

function toPublicSettings(row) {
  return {
    eventTitle: row && row.event_title ? row.event_title : 'Annual Campus Treasure Hunt 2026',
    eventStartedAt: row && row.event_started_at
      ? (row.event_started_at instanceof Date ? row.event_started_at.toISOString() : row.event_started_at)
      : new Date().toISOString()
  };
}

module.exports = { toUser, toDiscovery, toTreasure, toTreasureMarkerOnly, toPublicSettings };
