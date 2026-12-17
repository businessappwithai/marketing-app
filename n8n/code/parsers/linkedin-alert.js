'use strict';
// LinkedIn job-alert email -> RawPosting fields. Template changes over time; when 0 jobs are
// found the email falls back to OpenClaw extraction (docs/architecture/05-email-ingestion.md).
const { extractJobCards, splitCompanyLocation } = require('./alert-common.js');
const { detectRemoteType } = require('../text.js');

// ---- BEGIN SHARED parser-linkedin ----
const LINKEDIN_JOB_RE = /linkedin\.com\/(?:comm\/)?jobs\/view\/(\d+)/i;

function parseLinkedinAlert(html) {
  return extractJobCards(html, LINKEDIN_JOB_RE)
    .map((c) => {
      const title = c.anchorTexts.find((t) => t.length > 2) || c.lines[0] || '';
      const rest = c.lines.filter((l) => l !== title && !c.anchorTexts.includes(l));
      const { company, location } = splitCompanyLocation(rest[0]);
      return {
        source_id: 'linkedin',
        external_id: c.id,
        url: `https://www.linkedin.com/jobs/view/${c.id}`,
        title,
        company,
        location,
        remote_type: detectRemoteType(location, rest.join(' ')),
        description: rest.slice(1).join('\n'),
      };
    })
    .filter((j) => j.title);
}
// ---- END SHARED parser-linkedin ----

module.exports = { parseLinkedinAlert, LINKEDIN_JOB_RE };
