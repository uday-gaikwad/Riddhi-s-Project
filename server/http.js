'use strict';

const MAX_BODY_BYTES = 4 * 1024 * 1024; // stay below Vercel's 4.5 MB request body limit

function sendJson(res, status, payload) {
  if (res.headersSent) return;
  const body = JSON.stringify(payload);
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store, max-age=0');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.end(body);
}

function methodNotAllowed(res, allowed) {
  res.setHeader('Allow', allowed.join(', '));
  return sendJson(res, 405, { error: 'method_not_allowed', message: 'Method not allowed.' });
}

function httpError(status, message, code) {
  const err = new Error(message);
  err.status = status;
  if (code) err.code = code;
  return err;
}

function readJson(req) {
  // Vercel's Node runtime pre-parses JSON bodies into req.body.
  if (req.body !== undefined && req.body !== null && typeof req.body === 'object' && !Buffer.isBuffer(req.body)) {
    return Promise.resolve(req.body);
  }
  if (typeof req.body === 'string' || Buffer.isBuffer(req.body)) {
    const raw = Buffer.isBuffer(req.body) ? req.body.toString('utf8') : req.body;
    if (Buffer.byteLength(raw) > MAX_BODY_BYTES) {
      return Promise.reject(httpError(413, 'Request body is too large.'));
    }
    try {
      return Promise.resolve(raw.trim() ? JSON.parse(raw) : {});
    } catch (_) {
      return Promise.reject(httpError(400, 'Invalid JSON body.'));
    }
  }
  if (req.readableEnded) return Promise.resolve({});
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let done = false;
    req.on('data', (chunk) => {
      if (done) return;
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        done = true;
        reject(httpError(413, 'Request body is too large.'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (done) return;
      done = true;
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw.trim()) return resolve({});
      try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return reject(httpError(400, 'Invalid JSON body.'));
        }
        resolve(parsed);
      } catch (_) {
        reject(httpError(400, 'Invalid JSON body.'));
      }
    });
    req.on('error', (err) => {
      if (done) return;
      done = true;
      reject(err);
    });
  });
}

const TRANSIENT_DB_CODES = new Set([
  'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'ENOTFOUND', 'EPIPE',
  '57P01', '57P02', '57P03', '53300', '08000', '08003', '08006', '08P01'
]);

function handleError(res, err) {
  if (err && err.status && err.status < 500 && err.status !== 503) {
    return sendJson(res, err.status, { error: 'bad_request', message: err.message || 'Bad request.' });
  }
  const transient = err && (TRANSIENT_DB_CODES.has(err.code) ||
    /timeout|connection terminated|connection timeout|too many clients|terminating connection/i.test(String(err.message || '')));
  if (err && err.status === 503 || transient) {
    console.error('[api] service unavailable:', err && (err.code || '') , err && err.message);
    return sendJson(res, 503, {
      error: 'service_unavailable',
      message: 'The treasure hunt service is temporarily unavailable. Please try again in a moment.'
    });
  }
  console.error('[api] unexpected error:', err && (err.stack || err.message || err));
  return sendJson(res, 500, { error: 'internal_error', message: 'Something went wrong. Please try again.' });
}

module.exports = { sendJson, methodNotAllowed, httpError, readJson, handleError };
