'use strict';

/**
 * Gives a user the Firebase Custom Claim  admin: true  (or removes it).
 * Admins can log in to the JavaScript admin dashboard; the Firestore rules
 * check this claim.
 *
 * Usage (e.g. in Google Cloud Shell):
 *   npm install firebase-admin
 *   node set-admin.js service-account.json someone@example.com          # make admin
 *   node set-admin.js service-account.json someone@example.com --remove # remove admin
 */

const path = require('path');
const { initializeApp, cert } = require('firebase-admin/app');
const { getAuth } = require('firebase-admin/auth');

async function main() {
  const [keyFile, email, flag] = process.argv.slice(2);
  if (!keyFile || !email) {
    console.log('Usage: node set-admin.js <service-account.json> <email> [--remove]');
    process.exit(1);
  }
  initializeApp({ credential: cert(require(path.resolve(keyFile))) });
  const auth = getAuth();
  const user = await auth.getUserByEmail(email);
  const makeAdmin = flag !== '--remove';
  await auth.setCustomUserClaims(user.uid, { ...(user.customClaims || {}), admin: makeAdmin });
  console.log(`${makeAdmin ? 'GRANTED' : 'REMOVED'} admin for ${email} (uid ${user.uid}).`);
  console.log('Sign out and back in to the dashboard for it to take effect.');
}

main().catch((err) => {
  console.error('Failed:', err.message);
  process.exit(1);
});
