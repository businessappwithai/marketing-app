'use strict';
// Himalayas JSON API job object -> Posting fields.
// Field names follow the public Himalayas jobs API; re-check against current docs (see 02-source-catalog †).
const { htmlToText, normalizeEmploymentType, toIsoDate, csv } = require('../text.js');

// ---- BEGIN SHARED normalize-himalayas ----
function normalizeHimalayas(job) {
  const locations = Array.isArray(job.locationRestrictions) ? job.locationRestrictions : [];
  const tz = Array.isArray(job.timezoneRestrictions) ? job.timezoneRestrictions : [];
  const url = job.applicationLink || job.guid || '';
  return {
    source_id: 'himalayas',
    external_id: String(job.guid || job.id || url),
    url: job.guid || url,
    title: job.title,
    company: job.companyName || '',
    location: locations.length ? locations.join(', ') : 'Worldwide',
    remote_type: 'remote',
    timezone_hint: tz.map((z) => (typeof z === 'number' ? `UTC${z >= 0 ? '+' : ''}${z}` : String(z))).join(','),
    employment_type: normalizeEmploymentType(job.employmentType),
    budget_min: job.minSalary || null,
    budget_max: job.maxSalary || null,
    currency: job.currency || (job.minSalary ? 'USD' : ''),
    rate_type: job.minSalary ? 'annual' : 'unknown',
    skills: csv([].concat(job.categories || [], job.parentCategories || [])),
    description: htmlToText(job.description || job.excerpt || ''),
    posted_at: toIsoDate(job.pubDate),
    expires_at: toIsoDate(job.expiryDate),
  };
}
// ---- END SHARED normalize-himalayas ----

module.exports = { normalizeHimalayas };
