'use strict';

/**
 * Connects the backend to YOUR Firebase project with the Admin SDK.
 *
 * Set ONE environment variable on Vercel:
 *   FIREBASE_SERVICE_ACCOUNT = the whole contents of the service-account JSON file
 *   (Firebase Console -> Project settings -> Service accounts -> Generate new private key)
 */

const { initializeApp, cert, getApps } = require('firebase-admin/app');
const { getFirestore, FieldValue } = require('firebase-admin/firestore');
const { getAuth } = require('firebase-admin/auth');
const { getMessaging } = require('firebase-admin/messaging');
const { createHandlers } = require('./handlers');
const { createRouter } = require('./router');

let router = null;

function loadServiceAccount() {
  const raw = process.env.FIREBASE_SERVICE_ACCOUNT;
  if (!raw) {
    throw new Error('FIREBASE_SERVICE_ACCOUNT is not set. Add it in Vercel -> Settings -> Environment Variables.');
  }
  const account = JSON.parse(raw);
  if (account.private_key) account.private_key = account.private_key.replace(/\\n/g, '\n');
  return account;
}

function getRouter() {
  if (router) return router;
  if (getApps().length === 0) initializeApp({ credential: cert(loadServiceAccount()) });

  const auth = getAuth();
  const handlers = createHandlers({
    db: getFirestore(),
    FieldValue,
    messaging: getMessaging(),
  });
  router = createRouter({
    handlers,
    verifyToken: async (token) => {
      const decoded = await auth.verifyIdToken(token);
      return { uid: decoded.uid, name: decoded.name, email: decoded.email };
    },
  });
  return router;
}

module.exports = { getRouter };
