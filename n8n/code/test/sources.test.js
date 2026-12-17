'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const fx = (f) => fs.readFileSync(path.join(__dirname, 'fixtures', f), 'utf8');
const { normalizeHimalayas } = require('../normalize/himalayas.js');
const { normalizeGreenhouse } = require('../normalize/greenhouse.js');
const { normalizeLever } = require('../normalize/lever.js');
const { normalizeRemoteOk, normalizeRemotive, normalizeJobicy, normalizeWwr } = require('../normalize/feeds.js');
const { buildPosting } = require('../posting.js');
const { parseLinkedinAlert } = require('../parsers/linkedin-alert.js');
const { parseNaukriAlert } = require('../parsers/naukri-alert.js');
const { routeEmail, classifyEmail, senderDomain } = require('../email-route.js');

test('Himalayas normalizer', () => {
  const [job] = JSON.parse(fx('himalayas.json')).jobs;
  const f = normalizeHimalayas(job);
  assert.equal(f.source_id, 'himalayas');
  assert.equal(f.company, 'Example Logistics');
  assert.equal(f.employment_type, 'full_time');
  assert.equal(f.budget_min, 90000);
  assert.equal(f.location, 'United States, Canada');
  assert.equal(f.timezone_hint, 'UTC-5,UTC-8');
  assert.match(f.description, /CRM/);
  assert.match(f.skills, /automation/);
  const { posting } = buildPosting(f);
  assert.equal(posting.url, 'https://himalayas.app/companies/example-logistics/jobs/senior-workflow-automation-engineer');
});

test('Greenhouse normalizer decodes entity-encoded content', () => {
  const [job] = JSON.parse(fx('greenhouse.json')).jobs;
  const f = normalizeGreenhouse(job, { identifier: 'exampleco', company_name: 'ExampleCo' });
  assert.equal(f.external_id, '4001234');
  assert.equal(f.board_id, 'greenhouse:exampleco');
  assert.equal(f.remote_type, 'remote');
  assert.match(f.description, /ERP/);
  assert.doesNotMatch(f.description, /&lt;|<p>/);
  assert.equal(buildPosting(f).posting.url, 'https://boards.greenhouse.io/exampleco/jobs/4001234?gh_src=abc');
});

test('Lever normalizer', () => {
  const [job] = JSON.parse(fx('lever.json'));
  const f = normalizeLever(job, { board_id: 'lever:exampleco', company_name: 'ExampleCo' });
  assert.equal(f.title, 'Low-Code Solutions Consultant');
  assert.equal(f.employment_type, 'contract');
  assert.equal(f.remote_type, 'hybrid');
  assert.equal(f.currency, 'INR');
  assert.equal(f.rate_type, 'annual');
  assert.match(f.description, /Requirements\n- Workflow design/);
});

test('Feed normalizers (Remote OK, Remotive, Jobicy, WWR)', () => {
  const r = normalizeRemoteOk({ id: 1, position: 'CRM Dev', company: 'X', tags: ['CRM', 'crm', 'js'], description: '<p>hi</p>', epoch: 1765962000 });
  assert.equal(r.skills, 'crm,js');
  assert.match(r.attribution, /Remote OK/);
  const rm = normalizeRemotive({ id: 2, url: 'https://remotive.com/remote-jobs/x-2', title: 'Ops', company_name: 'Y', salary: '$40-60/hr', job_type: 'contract', description: 'd' });
  assert.equal(rm.rate_type, 'hourly');
  assert.equal(rm.employment_type, 'contract');
  assert.match(rm.attribution, /Remotive/);
  const j = normalizeJobicy({ id: 3, url: 'u', jobTitle: 'T', companyName: 'Z', jobType: ['full-time'], annualSalaryMin: '50000', salaryCurrency: 'USD' });
  assert.equal(j.employment_type, 'full_time');
  assert.equal(j.budget_min, 50000);
  const w = normalizeWwr({ title: 'Acme Inc: Senior Rails Engineer', link: 'https://weworkremotely.com/remote-jobs/acme-senior-rails', guid: 'g1', content: '<p>x</p>' });
  assert.equal(w.company, 'Acme Inc');
  assert.equal(w.title, 'Senior Rails Engineer');
});

test('LinkedIn alert parser groups anchors per job and ignores non-job links', () => {
  const jobs = parseLinkedinAlert(fx('linkedin-alert.html'));
  assert.equal(jobs.length, 2);
  assert.deepEqual(
    { id: jobs[0].external_id, title: jobs[0].title, company: jobs[0].company, remote: jobs[0].remote_type, url: jobs[0].url },
    { id: '3900000001', title: 'CRM Implementation Specialist', company: 'Example Retail', remote: 'remote', url: 'https://www.linkedin.com/jobs/view/3900000001' },
  );
  assert.equal(jobs[1].company, 'Example Fintech');
  assert.equal(jobs[1].remote_type, 'hybrid');
});

test('Naukri alert parser', () => {
  const jobs = parseNaukriAlert(fx('naukri-alert.html'));
  assert.equal(jobs.length, 2);
  assert.equal(jobs[0].external_id, '171224000123');
  assert.equal(jobs[0].title, 'ERP Developer');
  assert.equal(jobs[0].company, 'Example Manufacturing');
  assert.equal(jobs[0].location, 'Chennai');
  assert.equal(jobs[0].currency, 'INR');
  assert.equal(jobs[0].budget_min, 800000);
  assert.ok(!jobs[0].url.includes('?'));
  assert.equal(jobs[1].remote_type, 'remote');
  assert.equal(jobs[1].budget_min, undefined);
});

test('Parsers return [] on unrelated email', () => {
  assert.deepEqual(parseLinkedinAlert('<p>Hello</p>'), []);
  assert.deepEqual(parseNaukriAlert(''), []);
});

test('Email routing and classification', () => {
  const routes = [
    { route_id: 'r1', sender_domain: 'linkedin.com', subject_regex: '(?i)job(s)? (alert|for you)|new jobs', source_id: 'linkedin', parser: 'dedicated:linkedin-alert', priority: 10 },
    { route_id: 'r2', sender_domain: 'linkedin.com', subject_regex: '', source_id: 'linkedin', parser: 'llm_fallback', priority: 50 },
  ];
  assert.equal(senderDomain('LinkedIn Job Alerts <jobalerts-noreply@linkedin.com>'), 'linkedin.com');
  assert.equal(routeEmail({ from: 'jobalerts-noreply@linkedin.com', subject: 'New jobs for CRM' }, routes).parser, 'dedicated:linkedin-alert');
  assert.equal(routeEmail({ from: 'messages-noreply@linkedin.com', subject: 'You have a message' }, routes).parser, 'llm_fallback');
  assert.equal(routeEmail({ from: 'x@unknown.org', subject: 'hi' }, routes).source_id, 'unknown');
  assert.equal(classifyEmail('Interview invitation: CRM Developer', ''), 'interview');
  assert.equal(classifyEmail('Your proposal was viewed', ''), 'proposal_response');
  assert.equal(classifyEmail('5 new jobs for "crm developer"', ''), 'job_alert');
  assert.equal(classifyEmail('Newsletter', 'weekly digest'), 'other');
});
