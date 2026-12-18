'use strict';

// Vercel serverless function. Every request to /api/<name> lands here,
// e.g. POST /api/createGroup  or  GET /api/health
const { getRouter } = require('../lib/firebase');

module.exports = async (req, res) => {
  const fnName = String((req.query && req.query.fn) || '');
  try {
    return await getRouter()(req, res, fnName);
  } catch (err) {
    // Only happens if the Firebase connection is not configured.
    console.error(err);
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.statusCode = 500;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ error: { code: 'internal', message: `Server setup problem: ${err.message}` } }));
  }
};
