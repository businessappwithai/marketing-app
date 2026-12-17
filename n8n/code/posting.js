'use strict';
// Builds the canonical Posting row (docs/architecture/03-data-model.md#postings).
const { postingKey, contentHash, sha256 } = require('./hash.js');
const { canonicalizeUrl } = require('./canonicalize-url.js');
const { excerpt } = require('./text.js');

// ---- BEGIN SHARED posting ----
const POSTING_DEFAULTS = {
  board_id: '', company: '', location: '', remote_type: 'unknown', timezone_hint: '',
  employment_type: 'unknown', budget_min: null, budget_max: null, currency: '', rate_type: 'unknown',
  skills: '', attribution: '', posted_at: '', expires_at: '', duplicate_of: '',
};

/**
 * @param {object} f fields from a source normalizer. Must include source_id, title, url,
 *                   description (full plain text) and external_id (or url as fallback).
 * @param {string} nowIso
 */
function buildPosting(f, nowIso) {
  if (!f.source_id) throw new Error('buildPosting: source_id required');
  if (!f.title) throw new Error('buildPosting: title required');
  const url = canonicalizeUrl(f.url);
  const externalId = String(f.external_id || '') || sha256(url);
  const key = postingKey(f.source_id, externalId);
  const description = String(f.description || '');
  const now = nowIso || new Date().toISOString();
  const p = Object.assign({}, POSTING_DEFAULTS, f, {
    posting_key: key,
    external_id: externalId,
    url,
    content_hash: contentHash(f.title, f.company, f.location),
    description_excerpt: excerpt(description, 4000),
    description_path: `/data/artifacts/postings/${key}.txt`,
    status: 'new',
    first_seen_at: now,
    updated_at: now,
  });
  delete p.description;
  // Full text travels alongside (not stored in the row) so a later node can write the file.
  return { posting: p, description_full: description };
}
// ---- END SHARED posting ----

module.exports = { buildPosting, POSTING_DEFAULTS };
