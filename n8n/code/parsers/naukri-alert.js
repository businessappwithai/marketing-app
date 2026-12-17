'use strict';
// Naukri job-alert email -> RawPosting fields.
const { extractJobCards } = require('./alert-common.js');
const { parseBudget, detectRemoteType } = require('../text.js');

// ---- BEGIN SHARED parser-naukri ----
const NAUKRI_JOB_RE = /naukri\.com\/job-listings-[a-z0-9-]*?-(\d{9,})/i;

function parseNaukriAlert(html) {
  return extractJobCards(html, NAUKRI_JOB_RE)
    .map((c) => {
      const title = c.anchorTexts.find((t) => t.length > 2) || c.lines[0] || '';
      const rest = c.lines.filter((l) => l !== title && !c.anchorTexts.includes(l));
      const company = rest[0] || '';
      const exp = rest.find((l) => /\byrs?\b|\byears?\b/i.test(l)) || '';
      const salaryLine = rest.find((l) => /(lpa|lakhs?|₹|inr|not disclosed)/i.test(l)) || '';
      const location = rest.find((l) => l !== company && l !== exp && l !== salaryLine && !/apply|view/i.test(l)) || '';
      const budget = /not disclosed/i.test(salaryLine) ? {} : parseBudget(salaryLine);
      const href = c.href.split('?')[0];
      return Object.assign(
        {
          source_id: 'naukri',
          external_id: c.id,
          url: href.startsWith('http') ? href : `https://www.naukri.com${href}`,
          title,
          company,
          location,
          remote_type: detectRemoteType(location, title),
          description: [exp && `Experience: ${exp}`, salaryLine && `Salary: ${salaryLine}`].filter(Boolean).join('\n'),
        },
        budget,
      );
    })
    .filter((j) => j.title);
}
// ---- END SHARED parser-naukri ----

module.exports = { parseNaukriAlert, NAUKRI_JOB_RE };
