'use strict';
// Route an inbound email to a source + parser, and classify it deterministically.

// ---- BEGIN SHARED email-route ----
function senderDomain(from) {
  const m = /@([A-Za-z0-9.-]+)/.exec(String(from || ''));
  if (!m) return '';
  const parts = m[1].toLowerCase().split('.');
  // collapse subdomains like jobalerts-noreply.linkedin.com / mail.naukri.com -> linkedin.com
  return parts.slice(-2).join('.');
}

/**
 * @param {{from:string, subject:string}} msg
 * @param {Array<{route_id:string,sender_domain:string,subject_regex:string,source_id:string,parser:string,priority:number}>} routes
 */
function routeEmail(msg, routes) {
  const domain = senderDomain(msg.from);
  const sorted = (routes || []).slice().sort((a, b) => Number(a.priority || 100) - Number(b.priority || 100));
  for (const r of sorted) {
    if (r.sender_domain && r.sender_domain.toLowerCase() !== domain) continue;
    if (r.subject_regex) {
      let re;
      const raw = String(r.subject_regex);
      const ci = raw.startsWith('(?i)');
      try { re = new RegExp(ci ? raw.slice(4) : raw, ci ? 'i' : ''); } catch (e) { continue; }
      if (!re.test(msg.subject || '')) continue;
    }
    return { sender_domain: domain, source_id: r.source_id, parser: r.parser || 'llm_fallback', route_id: r.route_id };
  }
  return { sender_domain: domain, source_id: 'unknown', parser: 'llm_fallback', route_id: '' };
}

function classifyEmail(subject, text) {
  const s = `${subject || ''}\n${String(text || '').slice(0, 2000)}`.toLowerCase();
  if (/\b(offer letter|job offer|pleased to offer)\b/.test(s)) return 'offer';
  if (/\binterview\b/.test(s)) return 'interview';
  if (/\b(your proposal|proposal (was )?(viewed|declined|accepted)|bid (was )?(awarded|accepted|rejected))\b/.test(s)) return 'proposal_response';
  if (/\b(application (status|update|received)|we have received your application|not moving forward|shortlisted)\b/.test(s)) return 'status_update';
  if (/\b(invit(ed|ation) to (apply|interview|submit)|wants you to apply|invited you)\b/.test(s)) return 'invitation';
  if (/\b(job alert|jobs? for you|new jobs?|recommended jobs?|matching (jobs?|projects?)|new projects?|saved search|lead)\b/.test(s)) return 'job_alert';
  if (/\b(recruiter|opportunity|position|role)\b/.test(s)) return 'recruiter';
  return 'other';
}
// ---- END SHARED email-route ----

module.exports = { senderDomain, routeEmail, classifyEmail };
