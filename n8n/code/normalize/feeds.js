'use strict';
// Normalizers for public remote-job feeds: Remote OK, Remotive, Jobicy, We Work Remotely (RSS).
// Field names follow each provider's public feed; re-check at implementation time.
const { htmlToText, parseBudget, normalizeEmploymentType, toIsoDate, csv } = require('../text.js');

// ---- BEGIN SHARED normalize-feeds ----
function normalizeRemoteOk(job) {
  return {
    source_id: 'remoteok',
    external_id: String(job.id),
    url: job.url || `https://remoteok.com/remote-jobs/${job.id}`,
    title: job.position,
    company: job.company || '',
    location: job.location || 'Worldwide',
    remote_type: 'remote',
    employment_type: 'unknown',
    budget_min: job.salary_min || null,
    budget_max: job.salary_max || null,
    currency: job.salary_min ? 'USD' : '',
    rate_type: job.salary_min ? 'annual' : 'unknown',
    skills: csv(job.tags || []),
    description: htmlToText(job.description),
    attribution: 'Job via Remote OK (https://remoteok.com)',
    posted_at: toIsoDate(job.epoch || job.date),
  };
}

function normalizeRemotive(job) {
  const b = parseBudget(job.salary);
  return Object.assign(
    {
      source_id: 'remotive',
      external_id: String(job.id),
      url: job.url,
      title: job.title,
      company: job.company_name || '',
      location: job.candidate_required_location || 'Worldwide',
      remote_type: 'remote',
      employment_type: normalizeEmploymentType(job.job_type),
      skills: csv([].concat(job.tags || [], job.category || [])),
      description: htmlToText(job.description),
      attribution: 'Job via Remotive (https://remotive.com)',
      posted_at: toIsoDate(job.publication_date),
    },
    b,
  );
}

function normalizeJobicy(job) {
  const types = [].concat(job.jobType || []);
  return {
    source_id: 'jobicy',
    external_id: String(job.id),
    url: job.url,
    title: job.jobTitle,
    company: job.companyName || '',
    location: job.jobGeo || 'Anywhere',
    remote_type: 'remote',
    employment_type: normalizeEmploymentType(types[0]),
    budget_min: job.annualSalaryMin ? Number(job.annualSalaryMin) : null,
    budget_max: job.annualSalaryMax ? Number(job.annualSalaryMax) : null,
    currency: job.salaryCurrency || '',
    rate_type: job.annualSalaryMin ? 'annual' : 'unknown',
    skills: csv([].concat(job.jobIndustry || [])),
    description: htmlToText(job.jobDescription || job.jobExcerpt),
    posted_at: toIsoDate(job.pubDate),
  };
}

/** n8n RSS Read item from We Work Remotely. Title format: "Company: Job title". */
function normalizeWwr(item) {
  const title = String(item.title || '');
  const idx = title.indexOf(':');
  const company = idx > 0 ? title.slice(0, idx).trim() : '';
  const jobTitle = idx > 0 ? title.slice(idx + 1).trim() : title;
  return {
    source_id: 'weworkremotely',
    external_id: String(item.guid || item.link),
    url: item.link,
    title: jobTitle,
    company,
    location: item.region || 'Anywhere',
    remote_type: 'remote',
    employment_type: normalizeEmploymentType(item.type),
    skills: csv(item.categories || []),
    description: htmlToText(item.content || item.contentSnippet || ''),
    posted_at: toIsoDate(item.pubDate || item.isoDate),
  };
}
// ---- END SHARED normalize-feeds ----

module.exports = { normalizeRemoteOk, normalizeRemotive, normalizeJobicy, normalizeWwr };
