'use strict';

const { sendJson, methodNotAllowed, handleError } = require('../server/http');

module.exports = async function handler(req, res) {
  if (req.method !== 'GET') return methodNotAllowed(res, ['GET']);
  try {
    const supabaseUrl = String(process.env.SUPABASE_URL || '').replace(/\/+$/, '');
    const supabaseAnonKey = process.env.SUPABASE_ANON_KEY || '';
    const cloudEnabled = Boolean(supabaseUrl && supabaseAnonKey);
    return sendJson(res, 200, {
      cloudEnabled,
      supabaseUrl: cloudEnabled ? supabaseUrl : null,
      supabaseAnonKey: cloudEnabled ? supabaseAnonKey : null,
      pollIntervalMs: 12000
    });
  } catch (err) {
    return handleError(res, err);
  }
};
