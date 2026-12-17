'use strict';
// Greenhouse Job Board API: GET /v1/boards/{token}/jobs?content=true -> jobs[] item.
const { htmlToText, detectRemoteType, toIsoDate } = require('../text.js');

// ---- BEGIN SHARED normalize-greenhouse ----
function normalizeGreenhouse(job, board) {
  const b = board || {};
  const location = (job.location && job.location.name) || '';
  const text = htmlToText(job.content || '');
  return {
    source_id: 'greenhouse',
    board_id: b.board_id || (b.identifier ? `greenhouse:${b.identifier}` : ''),
    external_id: String(job.id),
    url: job.absolute_url,
    title: job.title,
    company: b.company_name || '',
    location,
    remote_type: detectRemoteType(location, job.title),
    employment_type: 'unknown',
    skills: '',
    description: text,
    posted_at: toIsoDate(job.first_published || job.updated_at),
  };
}
// ---- END SHARED normalize-greenhouse ----

module.exports = { normalizeGreenhouse };
