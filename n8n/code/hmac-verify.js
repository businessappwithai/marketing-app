'use strict';
// HMAC-SHA256 verification for /webhook/intake and company careers webhooks.
// Header: X-Signature: sha256=<hex of HMAC(secret, timestamp + "." + rawBody)>, X-Timestamp: <unix seconds>

// ---- BEGIN SHARED hmac-verify ----
const __hcrypto = require('crypto');

function signHmac(secret, timestamp, rawBody) {
  return 'sha256=' + __hcrypto.createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest('hex');
}

function verifyHmac(secret, signature, timestamp, rawBody, nowSec) {
  if (!secret || !signature || !timestamp) return false;
  const now = typeof nowSec === 'number' ? nowSec : Math.floor(Date.now() / 1000);
  if (Math.abs(now - Number(timestamp)) > 300) return false;
  const expected = Buffer.from(signHmac(secret, timestamp, rawBody));
  const got = Buffer.from(String(signature));
  return expected.length === got.length && __hcrypto.timingSafeEqual(expected, got);
}
// ---- END SHARED hmac-verify ----

module.exports = { signHmac, verifyHmac };
