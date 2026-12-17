'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const { verifyDiscordSignature, buildCustomId, parseCustomId, checkApproval } = require('../discord-verify.js');
const { buildReviewMessage, formatBudget } = require('../discord-message.js');

function keypair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const der = publicKey.export({ format: 'der', type: 'spki' });
  return { pubHex: der.subarray(der.length - 32).toString('hex'), privateKey };
}

test('verifyDiscordSignature accepts valid and rejects tampered/stale requests', () => {
  const { pubHex, privateKey } = keypair();
  const ts = '1765965600';
  const body = '{"type":1}';
  const sig = crypto.sign(null, Buffer.from(ts + body), privateKey).toString('hex');
  assert.equal(verifyDiscordSignature(pubHex, sig, ts, body, 1765965600), true);
  assert.equal(verifyDiscordSignature(pubHex, sig, ts, Buffer.from(body), 1765965700), true);
  assert.equal(verifyDiscordSignature(pubHex, sig, ts, '{"type":2}', 1765965600), false);
  assert.equal(verifyDiscordSignature(pubHex, sig, ts, body, 1765965600 + 3600), false);
  assert.equal(verifyDiscordSignature(keypair().pubHex, sig, ts, body, 1765965600), false);
  assert.equal(verifyDiscordSignature(pubHex, 'zz', ts, body, 1765965600), false);
  assert.equal(verifyDiscordSignature('', sig, ts, body), false);
});

test('custom_id round trip and validation', () => {
  const id = buildCustomId('submit', '6f1c2d3e-aaaa-bbbb-cccc-1234567890ab', 'n0nce123');
  assert.ok(id.length <= 100);
  assert.deepEqual(parseCustomId(id), { action: 'submit', approval_id: '6f1c2d3e-aaaa-bbbb-cccc-1234567890ab', nonce: 'n0nce123' });
  assert.equal(parseCustomId('act:delete_everything:x:y'), null);
  assert.equal(parseCustomId('garbage'), null);
  assert.throws(() => buildCustomId('nope', 'a', 'b'));
});

test('checkApproval enforces allowlist, nonce, status and expiry', () => {
  const approval = { approval_id: 'a1', nonce: 'n1', status: 'pending', expires_at: '2026-12-20T00:00:00Z' };
  const parsed = { action: 'submit', approval_id: 'a1', nonce: 'n1' };
  const now = '2026-12-17T00:00:00Z';
  assert.equal(checkApproval(approval, parsed, '111', ['111'], now), '');
  assert.equal(checkApproval(approval, parsed, '222', ['111'], now), 'not_authorized');
  assert.equal(checkApproval(approval, { ...parsed, nonce: 'old' }, '111', ['111'], now), 'stale_nonce');
  assert.equal(checkApproval({ ...approval, status: 'executed' }, parsed, '111', ['111'], now), 'bad_status:executed');
  assert.equal(checkApproval(approval, parsed, '111', ['111'], '2026-12-21T00:00:00Z'), 'expired');
  assert.equal(checkApproval(null, parsed, '111', ['111'], now), 'unknown_approval');
  assert.equal(checkApproval({ ...approval, status: 'failed' }, { ...parsed, action: 'retry' }, '111', ['111'], now), '');
});

test('buildReviewMessage shows submit only when allowed and keeps attribution', () => {
  const p = { title: 'CRM portal', url: 'https://remoteok.com/remote-jobs/1', company: 'X', budget_min: 40, budget_max: 60, currency: 'USD', rate_type: 'hourly', remote_type: 'remote', employment_type: 'contract', attribution: 'Job via Remote OK (https://remoteok.com)', source_id: 'remoteok' };
  const e = { score: 82, fit_band: 'strong', rationale: 'Fits forms. Fits workflows. Budget ok. Extra.', risks: 'None' };
  const a = { approval_id: 'a1', nonce: 'n1' };
  const noSubmit = buildReviewMessage(p, e, a, { allow_submit: false });
  const labels = noSubmit.components[0].components.map((b) => b.label);
  assert.ok(!labels.includes('Approve & Submit'));
  assert.ok(labels.includes('Open official link'));
  assert.equal(noSubmit.embeds[0].footer.text, p.attribution);
  assert.equal(noSubmit.embeds[0].title, '[STRONG · 82] CRM portal');
  assert.deepEqual(noSubmit.allowed_mentions, { parse: [] });
  const withSubmit = buildReviewMessage(p, e, a, { allow_submit: true });
  assert.equal(withSubmit.components[0].components[0].label, 'Approve & Submit');
  assert.ok(withSubmit.components.every((row) => row.components.length <= 5));
  assert.equal(formatBudget(p), 'USD 40–60/hr');
  assert.equal(formatBudget({}), 'Not stated');
});
