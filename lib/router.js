'use strict';

/**
 * HTTP layer: CORS, sign-in check, JSON in/out.
 *
 * The app sends:   POST /api/<functionName>
 *                  Authorization: Bearer <Firebase ID token>
 *                  { ...data }
 * The API returns: 200 { "result": {...} }
 *              or  4xx/5xx { "error": { "code": "...", "message": "..." } }
 */

const { ApiError } = require('./handlers');
const { RuleError } = require('./ledger');

function setCors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
  res.setHeader('Access-Control-Max-Age', '86400');
}

function send(res, status, body) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify(body));
}

function sendError(res, err, logger) {
  if (err instanceof ApiError) {
    return send(res, err.status, { error: { code: err.code, message: err.message } });
  }
  if (err instanceof RuleError) {
    return send(res, 400, { error: { code: 'failed-precondition', message: err.message } });
  }
  logger.error(err);
  return send(res, 500, { error: { code: 'internal', message: 'Something went wrong. Please try again.' } });
}

function parseBody(req) {
  const body = req.body;
  if (body == null || body === '') return {};
  if (typeof body === 'string') {
    try {
      return JSON.parse(body);
    } catch {
      throw new ApiError('invalid-argument', 'Request body must be JSON.');
    }
  }
  if (typeof body === 'object') return body;
  return {};
}

/**
 * @param deps { handlers, verifyToken(token) -> {uid, name, email}, logger }
 */
function createRouter({ handlers, verifyToken, logger = console }) {
  return async function handle(req, res, fnName) {
    setCors(res);
    if (req.method === 'OPTIONS') {
      res.statusCode = 204;
      return res.end();
    }

    try {
      if (fnName === 'health') {
        return send(res, 200, { result: { ok: true, service: 'sikhwama-api', time: new Date().toISOString() } });
      }
      if (req.method !== 'POST') throw new ApiError('invalid-argument', 'Use POST.');

      const handler = Object.prototype.hasOwnProperty.call(handlers, fnName) ? handlers[fnName] : null;
      if (!handler) throw new ApiError('not-found', `Unknown function: ${fnName}`);

      const header = req.headers.authorization || req.headers.Authorization || '';
      const match = /^Bearer (.+)$/.exec(header);
      if (!match) throw new ApiError('unauthenticated', 'Please sign in first.');

      let user;
      try {
        user = await verifyToken(match[1]);
      } catch {
        throw new ApiError('unauthenticated', 'Your session has expired. Please sign in again.');
      }

      const result = await handler(user, parseBody(req));
      return send(res, 200, { result: result ?? {} });
    } catch (err) {
      return sendError(res, err, logger);
    }
  };
}

module.exports = { createRouter };
