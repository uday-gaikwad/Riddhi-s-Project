#!/usr/bin/env node
'use strict';

/**
 * Generates a salted scrypt hash for the admin passphrase.
 * Usage: npm run hash:admin -- "your passphrase"
 * Set the printed value as ADMIN_PASSPHRASE_HASH in Vercel Preview / .env.local only.
 */
const { hashPassphrase } = require('../server/admin');

const passphrase = process.argv.slice(2).join(' ');
if (!passphrase) {
  console.error('Usage: npm run hash:admin -- "your-admin-passphrase"');
  process.exit(1);
}
if (passphrase.length < 8) {
  console.error('Refusing to hash: choose an admin passphrase with at least 8 characters.');
  process.exit(1);
}
console.log(hashPassphrase(passphrase));
