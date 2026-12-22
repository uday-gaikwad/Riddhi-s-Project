'use strict';

const attempts = new Map();

function checkRateLimit(key, { windowMs = 10 * 60 * 1000, max = 8 } = {}) {
  const now = Date.now();
  let entry = attempts.get(key);
  if (!entry || now - entry.first > windowMs) {
    entry = { count: 0, first: now };
    attempts.set(key, entry);
  }
  return {
    allowed: entry.count < max,
    retryAfterSeconds: Math.max(1, Math.ceil((entry.first + windowMs - now) / 1000))
  };
}

function recordFailure(key) {
  const entry = attempts.get(key) || { count: 0, first: Date.now() };
  entry.count += 1;
  attempts.set(key, entry);
  if (attempts.size > 5000) attempts.clear();
}

function resetAttempts(key) {
  attempts.delete(key);
}

function clientKey(req) {
  const headers = (req && req.headers) || {};
  const forwarded = headers['x-forwarded-for'] || headers['X-Forwarded-For'];
  if (typeof forwarded === 'string' && forwarded.trim()) return forwarded.split(',')[0].trim();
  if (typeof headers['x-real-ip'] === 'string') return headers['x-real-ip'];
  return (req && req.socket && req.socket.remoteAddress) || 'unknown';
}

module.exports = { checkRateLimit, recordFailure, resetAttempts, clientKey };
