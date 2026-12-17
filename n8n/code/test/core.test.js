'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');

const { postingKey, contentHash, norm } = require('../hash.js');
const { canonicalizeUrl } = require('../canonicalize-url.js');
const { htmlToText, parseBudget, detectRemoteType, excerpt } = require('../text.js');
const { buildPosting } = require('../posting.js');
const { prefilter, scoreThreshold } = require('../prefilter.js');
const { validateSchema } = require('../schema-validate.js');
const { signHmac, verifyHmac } = require('../hmac-verify.js');

test('postingKey is deterministic and source-scoped', () => {
  assert.equal(postingKey('himalayas', 'x'), postingKey('himalayas', 'x'));
  assert.notEqual(postingKey('himalayas', 'x'), postingKey('jobicy', 'x'));
  assert.match(postingKey('a', 'b'), /^[0-9a-f]{64}$/);
  assert.throws(() => postingKey('a', ''));
});

test('contentHash ignores case, punctuation, accents and noise words', () => {
  assert.equal(
    contentHash('Senior CRM Developer (Remote)', 'Acmé Ltd.', 'Berlin, DE'),
    contentHash('senior crm developer', 'acme ltd', 'berlin de'),
  );
  assert.equal(norm('URGENT Hiring: Café-Ops!'), 'cafe ops');
});

test('canonicalizeUrl strips tracking params, fragment, trailing slash; forces https', () => {
  assert.equal(
    canonicalizeUrl('http://Boards.Greenhouse.io/exampleco/jobs/1/?utm_source=x&gh_jid=1&trk=a#apply'),
    'https://boards.greenhouse.io/exampleco/jobs/1?gh_jid=1',
  );
  assert.equal(canonicalizeUrl('not a url'), 'not a url');
  assert.equal(canonicalizeUrl(''), '');
});

test('htmlToText handles entity-encoded HTML and lists', () => {
  const t = htmlToText('&lt;p&gt;Hello &amp;amp; welcome&lt;/p&gt;&lt;ul&gt;&lt;li&gt;One&lt;/li&gt;&lt;/ul&gt;');
  assert.match(t, /Hello & welcome/);
  assert.match(t, /- One/);
  assert.doesNotMatch(t, /<|&lt;/);
});

test('parseBudget recognizes common formats', () => {
  assert.deepEqual(parseBudget('$40-60/hr'), { budget_min: 40, budget_max: 60, currency: 'USD', rate_type: 'hourly' });
  assert.deepEqual(parseBudget('$3,000 - $5,000 fixed'), { budget_min: 3000, budget_max: 5000, currency: 'USD', rate_type: 'fixed' });
  assert.deepEqual(parseBudget('₹12-18 LPA'), { budget_min: 1200000, budget_max: 1800000, currency: 'INR', rate_type: 'annual' });
  assert.deepEqual(parseBudget('USD 90k–120k per year'), { budget_min: 90000, budget_max: 120000, currency: 'USD', rate_type: 'annual' });
  assert.deepEqual(parseBudget('€500 fixed'), { budget_min: 500, budget_max: 500, currency: 'EUR', rate_type: 'fixed' });
  assert.deepEqual(parseBudget(''), { budget_min: null, budget_max: null, currency: '', rate_type: 'unknown' });
});

test('detectRemoteType and excerpt', () => {
  assert.equal(detectRemoteType('London (Hybrid)'), 'hybrid');
  assert.equal(detectRemoteType('Remote - US'), 'remote');
  assert.equal(detectRemoteType('Berlin'), 'unknown');
  const long = 'word '.repeat(2000);
  assert.ok(excerpt(long, 4000).length <= 4001);
});

test('buildPosting fills keys, canonical URL and status', () => {
  const { posting, description_full } = buildPosting(
    { source_id: 'lever', external_id: 'abc', url: 'https://jobs.lever.co/x/abc?utm_source=y', title: 'T', company: 'C', description: 'full text' },
    '2026-12-17T00:00:00.000Z',
  );
  assert.equal(posting.posting_key, postingKey('lever', 'abc'));
  assert.equal(posting.url, 'https://jobs.lever.co/x/abc');
  assert.equal(posting.status, 'new');
  assert.equal(posting.description_excerpt, 'full text');
  assert.equal(posting.description, undefined);
  assert.equal(description_full, 'full text');
  assert.equal(posting.description_path, `/data/artifacts/postings/${posting.posting_key}.txt`);
});

test('buildPosting derives external_id from URL when missing', () => {
  const a = buildPosting({ source_id: 'guru', url: 'https://www.guru.com/jobs/x?utm_source=e', title: 'T' }).posting;
  const b = buildPosting({ source_id: 'guru', url: 'https://www.guru.com/jobs/x', title: 'T' }).posting;
  assert.equal(a.posting_key, b.posting_key);
});

const rules = require('../../../config/seed/filters.json').map((r) => Object.assign({ enabled: true }, r));

test('prefilter applies exclusions, design-only, includes and budget minimums', () => {
  const base = { title: 'CRM portal build', description_excerpt: 'Need forms and dashboards', remote_type: 'remote', employment_type: 'contract' };
  assert.deepEqual(prefilter(base, rules, '2026-12-17T00:00:00Z'), { pass: true, reason: '' });
  assert.equal(prefilter({ ...base, description_excerpt: 'unpaid internship CRM' }, rules).reason, 'exclude_keyword:unpaid');
  assert.equal(prefilter({ title: 'Logo designer', description_excerpt: 'brand identity work' }, rules).pass, false);
  assert.equal(prefilter({ title: 'Barista', description_excerpt: 'coffee' }, rules).reason, 'no_include_keyword');
  assert.match(prefilter({ ...base, rate_type: 'hourly', budget_min: 5, budget_max: 8, currency: 'USD' }, rules).reason, /below_min_hourly/);
  assert.match(prefilter({ ...base, rate_type: 'fixed', budget_min: 50, budget_max: 100, currency: 'USD' }, rules).reason, /below_min_budget/);
  assert.equal(prefilter({ ...base, expires_at: '2020-01-01T00:00:00Z' }, rules).reason, 'expired');
  assert.equal(scoreThreshold(rules), 65);
});

test('validateSchema checks evaluation output', () => {
  const schema = require('../../../openclaw/schemas/evaluation.schema.json');
  const good = { score: 82, fit_band: 'strong', rationale: 'Fits forms+workflows.', appwithai_modules: ['forms'], risks: '', assumptions: [] };
  assert.deepEqual(validateSchema(schema, good), []);
  const bad = { score: 182, fit_band: 'great', rationale: '' };
  const errs = validateSchema(schema, bad);
  assert.ok(errs.some((e) => e.includes('$.score')));
  assert.ok(errs.some((e) => e.includes('$.fit_band')));
  assert.ok(errs.some((e) => e.includes('appwithai_modules: required')));
});

test('HMAC sign/verify with timestamp window', () => {
  const now = 1765965600;
  const sig = signHmac('s3cret', now, '{"a":1}');
  assert.equal(verifyHmac('s3cret', sig, now, '{"a":1}', now), true);
  assert.equal(verifyHmac('s3cret', sig, now, '{"a":2}', now), false);
  assert.equal(verifyHmac('other', sig, now, '{"a":1}', now), false);
  assert.equal(verifyHmac('s3cret', sig, now, '{"a":1}', now + 600), false);
});

// ---- OpenClaw chat-completions helpers ----
{
  const { buildChatRequest, parseChatResponse } = require('../openclaw-chat.js');
  test('openclaw-chat: builds a jobs-agent request with prompt, schema, profile', () => {
    const r = buildChatRequest({ prompt: '---\nprompt: x\n---\nDo it.', schema: { type: 'object' }, profile: 'P', input: { a: 1 }, previousErrors: ['$.x: required'] });
    assert.equal(r.model, 'openclaw/jobs');
    assert.equal(r.stream, false);
    assert.ok(r.messages[0].content.startsWith('Do it.'));
    assert.match(r.messages[0].content, /"type":"object"/);
    assert.match(r.messages[0].content, /capability profile/);
    assert.deepEqual(JSON.parse(r.messages[1].content), { a: 1, previous_errors: ['$.x: required'] });
  });
  test('openclaw-chat: parses fenced / thinking / plain replies and errors', () => {
    const wrap = (c) => ({ model: 'openclaw/jobs', choices: [{ message: { role: 'assistant', content: c } }] });
    assert.deepEqual(parseChatResponse(wrap('{"score":70}')).value, { score: 70 });
    assert.deepEqual(parseChatResponse(wrap('<think>hmm</think>\n```json\n{"score":1}\n```')).value, { score: 1 });
    assert.deepEqual(parseChatResponse(wrap('Here you go: {"a":{"b":2}} thanks')).value, { a: { b: 2 } });
    assert.match(parseChatResponse(wrap('no json')).error, /not valid JSON/);
    assert.match(parseChatResponse({ error: { message: 'boom' } }).error, /boom/);
    assert.match(parseChatResponse({ choices: [] }).error, /no message content/);
  });
}
