'use strict';
// Lever Postings API: GET /v0/postings/{site}?mode=json -> array item.
const { htmlToText, detectRemoteType, normalizeEmploymentType, toIsoDate } = require('../text.js');

// ---- BEGIN SHARED normalize-lever ----
function normalizeLever(job, board) {
  const b = board || {};
  const cat = job.categories || {};
  const lists = Array.isArray(job.lists)
    ? job.lists.map((l) => `${l.text}\n${htmlToText(l.content)}`).join('\n\n')
    : '';
  const description = [job.descriptionPlain || htmlToText(job.description), lists, job.additionalPlain || '']
    .filter(Boolean)
    .join('\n\n');
  const sr = job.salaryRange || {};
  const interval = String(sr.interval || '').toLowerCase();
  return {
    source_id: 'lever',
    board_id: b.board_id || (b.identifier ? `lever:${b.identifier}` : ''),
    external_id: String(job.id),
    url: job.hostedUrl || job.applyUrl,
    title: job.text,
    company: b.company_name || '',
    location: cat.location || (Array.isArray(cat.allLocations) ? cat.allLocations.join(', ') : ''),
    remote_type: job.workplaceType && job.workplaceType !== 'unspecified'
      ? (job.workplaceType === 'onsite' ? 'onsite' : job.workplaceType)
      : detectRemoteType(cat.location, job.text),
    employment_type: normalizeEmploymentType(cat.commitment),
    budget_min: sr.min || null,
    budget_max: sr.max || null,
    currency: sr.currency || '',
    rate_type: /hour/.test(interval) ? 'hourly' : /month/.test(interval) ? 'monthly' : sr.min ? 'annual' : 'unknown',
    skills: '',
    description,
    posted_at: toIsoDate(job.createdAt),
  };
}
// ---- END SHARED normalize-lever ----

module.exports = { normalizeLever };
