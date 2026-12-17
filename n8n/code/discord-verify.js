'use strict';
// Discord interaction signature verification (Ed25519) and custom_id helpers.
// Requires NODE_FUNCTION_ALLOW_BUILTIN=crypto in n8n.

// ---- BEGIN SHARED discord-verify ----
const __dcrypto = require('crypto');
const ED25519_SPKI_PREFIX = '302a300506032b6570032100';

/**
 * @param {string} publicKeyHex Discord application public key (hex, 32 bytes)
 * @param {string} signatureHex X-Signature-Ed25519 header
 * @param {string} timestamp    X-Signature-Timestamp header
 * @param {string|Buffer} rawBody exact request body bytes
 * @param {number} [nowSec]     for tests; rejects timestamps older/newer than 5 min
 */
function verifyDiscordSignature(publicKeyHex, signatureHex, timestamp, rawBody, nowSec) {
  try {
    if (!publicKeyHex || !signatureHex || !timestamp) return false;
    const now = typeof nowSec === 'number' ? nowSec : Math.floor(Date.now() / 1000);
    if (Math.abs(now - Number(timestamp)) > 300) return false;
    const key = __dcrypto.createPublicKey({
      key: Buffer.from(ED25519_SPKI_PREFIX + publicKeyHex, 'hex'),
      format: 'der',
      type: 'spki',
    });
    const msg = Buffer.concat([Buffer.from(String(timestamp)), Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(String(rawBody))]);
    return __dcrypto.verify(null, msg, key, Buffer.from(signatureHex, 'hex'));
  } catch (e) {
    return false;
  }
}

const ACTIONS = [
  'submit', 'confirm_submit', 'open_link', 'mark_applied', 'reject', 'snooze', 'regenerate', 'retry',
  // lead research (docs/architecture/11-lead-research.md)
  'approve_research', 'reject_research', 'approve_lead', 'reject_lead', 'more_research',
  'approve_brief', 'reject_brief', 'approve_outreach', 'reject_outreach',
];

function buildCustomId(action, approvalId, nonce) {
  if (!ACTIONS.includes(action)) throw new Error(`unknown action ${action}`);
  const id = `act:${action}:${approvalId}:${nonce}`;
  if (id.length > 100) throw new Error('custom_id exceeds 100 chars');
  return id;
}

function parseCustomId(customId) {
  const m = /^act:([a-z_]+):([A-Za-z0-9-]+):([A-Za-z0-9]+)$/.exec(String(customId || ''));
  if (!m || !ACTIONS.includes(m[1])) return null;
  return { action: m[1], approval_id: m[2], nonce: m[3] };
}

/** Returns an error string, or '' when the approval may be acted on. */
function checkApproval(approval, parsed, userId, approverIds, nowIso) {
  if (!approverIds.includes(String(userId))) return 'not_authorized';
  if (!approval) return 'unknown_approval';
  if (approval.nonce !== parsed.nonce) return 'stale_nonce';
  if (parsed.action === 'retry') {
    if (approval.status !== 'failed') return `bad_status:${approval.status}`;
  } else if (approval.status !== 'pending') {
    return `bad_status:${approval.status}`;
  }
  if (approval.expires_at && new Date(approval.expires_at) < new Date(nowIso || Date.now())) return 'expired';
  return '';
}
// ---- END SHARED discord-verify ----

module.exports = { verifyDiscordSignature, buildCustomId, parseCustomId, checkApproval, ACTIONS };
