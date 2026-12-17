'use strict';
// Identity and dedup keys. See docs/architecture/03-data-model.md#identity--dedup-keys
// The region between BEGIN/END SHARED is embedded verbatim into n8n Code nodes
// by scripts/build-workflows.mjs. Keep it free of local require()s.

// ---- BEGIN SHARED hash ----
const __crypto = require('crypto');

function sha256(s) {
  return __crypto.createHash('sha256').update(String(s), 'utf8').digest('hex');
}

const NOISE_WORDS = new Set(['remote', 'urgent', 'urgently', 'hiring', 'immediate', 'joiner', 'wfh', 'fully', 'job', 'opening']);

function norm(s) {
  return String(s || '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .split(' ')
    .filter((w) => w && !NOISE_WORDS.has(w))
    .join(' ')
    .trim();
}

function postingKey(sourceId, externalId) {
  if (!sourceId || !externalId) throw new Error('postingKey requires sourceId and externalId');
  return sha256(`${sourceId}|${externalId}`);
}

function contentHash(title, company, location) {
  return sha256(`${norm(title)}|${norm(company)}|${norm(location)}`);
}
// ---- END SHARED hash ----

module.exports = { sha256, norm, postingKey, contentHash };
