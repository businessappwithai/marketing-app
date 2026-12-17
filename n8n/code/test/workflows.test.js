'use strict';
// Executes generated Code nodes from n8n/workflows/*.json with a mocked n8n runtime,
// proving the embedded shared code works as pasted (not just as modules).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const WF_DIR = path.join(__dirname, '..', '..', 'workflows');
const fx = (f) => fs.readFileSync(path.join(__dirname, 'fixtures', f), 'utf8');
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;

function codeNode(file, name) {
  const wf = JSON.parse(fs.readFileSync(path.join(WF_DIR, file), 'utf8'));
  const n = wf.nodes.find((x) => x.name === name);
  assert.ok(n, `${file}: node ${name} missing`);
  return n.parameters.jsCode;
}

/** nodes: { 'Node name': [json, ...] }, input: [json, ...] */
async function run(file, name, nodes, input) {
  const items = (arr) => (arr || []).map((json) => ({ json }));
  const $ = (n) => {
    if (!(n in nodes)) throw new Error(`mock: node ${n} not provided`);
    const list = items(nodes[n]);
    return { all: () => list, first: () => list[0] };
  };
  const $input = { all: () => items(input), first: () => items(input)[0] };
  const ctx = { helpers: { prepareBinaryData: async (buf, fileName) => ({ fileName, data: buf.toString('base64') }) } };
  const fn = new AsyncFunction('$', '$input', 'require', codeNode(file, name));
  return (await fn.call(ctx, $, $input, require)).map((i) => i.json);
}

const settings = (o) => Object.entries(o).map(([setting_key, value]) => ({ setting_key, value }));

test('30 Normalize: mixed sources, dedup within batch, error counting', async () => {
  const him = JSON.parse(fx('himalayas.json')).jobs;
  const gh = JSON.parse(fx('greenhouse.json')).jobs[0];
  const raw = [
    ...him.map((j) => ({ kind: 'raw_posting', source_id: 'himalayas', raw_payload: JSON.stringify(j) })),
    { kind: 'raw_posting', source_id: 'himalayas', raw_payload: JSON.stringify(him[0]) }, // duplicate in batch
    { kind: 'raw_posting', source_id: 'greenhouse', raw_payload: JSON.stringify({ job: gh, board: { identifier: 'exampleco', company_name: 'ExampleCo' } }) },
    { kind: 'raw_posting', source_id: 'linkedin', raw_payload: JSON.stringify({ title: 'CRM Specialist', url: 'https://www.linkedin.com/jobs/view/1', external_id: '1', budget_text: '$40-60/hr' }) },
    { kind: 'raw_posting', source_id: 'himalayas', raw_payload: '{not json' },
  ];
  const out = await run('30-normalize-dedupe.json', 'Normalize', { 'When called': [{ raw_postings: raw }] }, []);
  assert.equal(out.length, 4);
  assert.ok(out.every((o) => o.normalize_errors === 1));
  const li = out.find((o) => o.row.source_id === 'linkedin');
  assert.equal(li.row.rate_type, 'hourly');
  assert.equal(li.row.budget_max, 60);
  assert.equal(li.row.budget_text, undefined);
  assert.equal(out.find((o) => o.row.source_id === 'greenhouse').row.board_id, 'greenhouse:exampleco');
});

test('30 Decide: update, duplicate, supersede, filtered, evaluate', async () => {
  const filters = require('../../../config/seed/filters.json').map((r) => ({ ...r, enabled: true }));
  const cur = { row: { posting_key: 'k-new', content_hash: 'h', source_id: 'greenhouse', title: 'CRM portal', description_excerpt: 'workflow', remote_type: 'remote' }, description_full: 'Build a CRM with approval workflow' };
  const base = { 'Loop over postings': [cur], 'Get filters': filters };
  let [d] = await run('30-normalize-dedupe.json', 'Decide', { ...base, 'Get by key': [{ posting_key: 'k-new' }], 'Get by content hash': [{}] }, []);
  assert.equal(d.decision, 'update');
  [d] = await run('30-normalize-dedupe.json', 'Decide', { ...base, 'Get by key': [{}], 'Get by content hash': [{ posting_key: 'k-old', source_id: 'himalayas', status: 'in_review' }] }, []);
  assert.equal(d.decision, 'duplicate');
  assert.equal(d.row.duplicate_of, 'k-old');
  [d] = await run('30-normalize-dedupe.json', 'Decide', { ...base, 'Get by key': [{}], 'Get by content hash': [{ posting_key: 'k-old', source_id: 'himalayas', status: 'new' }] }, []);
  assert.equal(d.decision, 'supersede');
  assert.equal(d.supersedes, 'k-old');
  [d] = await run('30-normalize-dedupe.json', 'Decide', { ...base, 'Loop over postings': [{ ...cur, description_full: 'unpaid CRM' }], 'Get by key': [{}], 'Get by content hash': [{}] }, []);
  assert.equal(d.decision, 'filtered');
  assert.equal(d.row.status_reason, 'exclude_keyword:unpaid');
  [d] = await run('30-normalize-dedupe.json', 'Decide', { ...base, 'Get by key': [{}], 'Get by content hash': [{}] }, []);
  assert.equal(d.decision, 'evaluate');
  assert.equal(d.row.status, 'evaluating');
});

test('20 Route & parse: dedicated LinkedIn parser, status mail, LLM fallback', async () => {
  const routes = fs.readFileSync(path.join(__dirname, '..', '..', '..', 'config', 'seed', 'email_routes.csv'), 'utf8')
    .trim().split('\n').slice(1).map((l) => { const [route_id, sender_domain, subject_regex, source_id, parser, priority] = l.split(','); return { route_id, sender_domain, subject_regex, source_id, parser, priority: Number(priority) }; });
  const mail = (o) => ({ 'Loop over emails': [{ id: 'g1', headers: { 'message-id': '<m1@x>' }, date: '2026-12-17T10:00:00Z', ...o }], 'Already processed?': [{}], 'Get email routes': routes });
  let [r] = await run('20-email-ingest.json', 'Route & parse', mail({ from: { text: 'LinkedIn <jobalerts-noreply@linkedin.com>' }, subject: 'New jobs for CRM', html: fx('linkedin-alert.html') }), []);
  assert.equal(r.route, 'parsed');
  assert.equal(r.raw_postings.length, 2);
  assert.equal(r.email_row.parser, 'dedicated:linkedin-alert');
  assert.match(r.email_row.message_path, /^\/data\/artifacts\/email\/\d{4}\/\d{2}\/[0-9a-f]{64}\.json$/);
  [r] = await run('20-email-ingest.json', 'Route & parse', mail({ from: 'noreply@freelancer.com', subject: 'Your proposal was viewed', text: '' }), []);
  assert.equal(r.route, 'status');
  [r] = await run('20-email-ingest.json', 'Route & parse', mail({ from: 'alerts@guru.com', subject: '5 new projects matching your search', html: '<p>Project A</p>' }), []);
  assert.equal(r.route, 'llm');
  assert.equal(r.llm_request.model, 'openclaw/jobs');
  assert.equal(r.llm_request.messages[0].role, 'system');
  assert.match(r.llm_request.messages[0].content, /Response JSON schema/);
  assert.equal(JSON.parse(r.llm_request.messages[1].content).sender_domain, 'guru.com');
  [r] = await run('20-email-ingest.json', 'Route & parse', { ...mail({}), 'Already processed?': [{ message_id: '<m1@x>' }] }, []);
  assert.equal(r.route, 'skip');
});

test('50 Verify & parse: signature, PING, authorization, component', async () => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const der = publicKey.export({ format: 'der', type: 'spki' });
  const pub = der.subarray(der.length - 32).toString('hex');
  const S = settings({ discord_public_key: pub, discord_approver_ids: '111' });
  const call = (body, { tamper = false } = {}) => {
    const ts = String(Math.floor(Date.now() / 1000));
    const raw = JSON.stringify(body);
    const sig = crypto.sign(null, Buffer.from(ts + raw), privateKey).toString('hex');
    const sent = tamper ? raw.replace('1', '2') : raw;
    return run('50-discord-interactions.json', 'Verify & parse', {
      'Get settings': S,
      'Capture raw body': [{ headers: { 'x-signature-ed25519': sig, 'x-signature-timestamp': ts }, raw_b64: Buffer.from(sent).toString('base64') }],
    }, []);
  };
  assert.equal((await call({ type: 1 }))[0].response.type, 1);
  assert.equal((await call({ type: 1 }, { tamper: true }))[0].status, 401);
  assert.equal((await call({ type: 3, member: { user: { id: '999' } }, data: { custom_id: 'act:submit:a-1:n1' } }))[0].route, 'denied');
  const [c] = await call({ type: 3, member: { user: { id: '111' } }, data: { custom_id: 'act:submit:a-1:n1' } });
  assert.equal(c.route, 'component');
  assert.deepEqual(c.parsed, { action: 'submit', approval_id: 'a-1', nonce: 'n1' });
});

test('60 Guard: blocks unless every condition holds; dry run by default', async () => {
  const ok = {
    'Get settings': settings({ discord_approver_ids: '111', freelancer_bidder_id: '42' }),
    'Get approval': [{ approval_id: 'a1', status: 'approved', action: 'submit', decided_by: '111', posting_key: 'p1', expires_at: '2999-01-01T00:00:00Z' }],
    'Get posting': [{ posting_key: 'p1', external_id: '123', source_id: 'freelancer' }],
    'Get source': [{ source_id: 'freelancer', tier: 'full_api', allow_submit: true }],
    'Get proposal': [{ posting_key: 'p1', bid_amount: 500, bid_period_days: 10 }],
    'Get prior actions': [{}],
  };
  const input = [{ data: 'Hello, here is my proposal.' }];
  let [g] = await run('60-execute-action.json', 'Guard', ok, input);
  assert.equal(g.route, 'dry_run');
  assert.equal(g.request.body.project_id, 123);
  [g] = await run('60-execute-action.json', 'Guard', { ...ok, 'Get settings': settings({ discord_approver_ids: '111', freelancer_bidder_id: '42', dry_run_submissions: 'false' }) }, input);
  assert.equal(g.route, 'freelancer');
  const blocked = async (patch) => (await run('60-execute-action.json', 'Guard', { ...ok, ...patch }, input))[0].reason;
  assert.match(await blocked({ 'Get source': [{ source_id: 'freelancer', tier: 'full_api', allow_submit: false }] }), /source_submit_not_allowed/);
  assert.match(await blocked({ 'Get approval': [{ ...ok['Get approval'][0], status: 'pending' }] }), /approval_status/);
  assert.match(await blocked({ 'Get approval': [{ ...ok['Get approval'][0], decided_by: '999' }] }), /approver_not_allowlisted/);
  assert.match(await blocked({ 'Get prior actions': [{ action_id: 'x', result: 'success', dry_run: false }] }), /already_executed/);
  assert.match(await blocked({ 'Get posting': [{ posting_key: 'p1', external_id: '1', source_id: 'upwork' }], 'Get source': [{ source_id: 'upwork', tier: 'full_api', allow_submit: true }] }), /submit_not_implemented:upwork/);
  assert.match((await run('60-execute-action.json', 'Guard', ok, [{ data: '' }]))[0].reason, /proposal_missing/);
});

// ---- 70 research commands: Decide ----
const RS = settings({
  discord_owner_ids: 'owner1', discord_approver_ids: 'rev1', discord_guild_ids: 'g1', discord_command_channel_ids: 'ch1',
  discord_channel_leads: 'leads1', discord_channel_ops: 'ops1', system_paused: 'false', research_default_cost_ceiling_usd: '10',
  research_monthly_budget_usd: '100', research_cost_estimate_usd: '5', approval_ttl_hours: '72', outreach_send_enabled: 'false',
});
const rnodes = (input, extra) => ({ 'Get settings': RS, Input: [input], 'Get campaigns': [{}], 'Get leads': [{}], 'Get research approvals': [{}], 'Get hypotheses': [{}], 'Get outreach': [{}], 'Get lead evidence': [{}], ...(extra || {}) });
const cmd = (command, opts, extra) => ({ source: 'discord', kind: 'command', command, opts, user_id: 'rev1', guild_id: 'g1', channel_id: 'ch1', idempotency_key: 'i-1', ...(extra || {}) });

test('70 Decide: /research creates an awaiting_approval campaign + hash-bound approval, no external call', async () => {
  const [d] = await run('70-research-commands.json', 'Decide', rnodes(cmd('research', { objective: 'Mid-size logistics firms in Kerala still running dispatch on spreadsheets' })), []);
  const camp = d.ops.find((o) => o.table === 'research_campaigns').row;
  const ap = d.ops.find((o) => o.table === 'approvals').row;
  assert.equal(camp.status, 'awaiting_approval');
  assert.match(camp.campaign_id, /^C-[0-9a-f]{12}$/);
  assert.match(camp.prompt, /Mid-size logistics/);
  assert.equal(ap.entity_id, camp.campaign_id);
  assert.match(ap.content_hash, /^[0-9a-f]{64}$/);
  assert.equal(d.followups.length, 0, 'nothing starts before approval');
  assert.equal(d.response.type, 4);
});

test('70 Decide: allowlists, roles and pause are enforced', async () => {
  let [d] = await run('70-research-commands.json', 'Decide', rnodes(cmd('research', { objective: 'x'.repeat(20) }, { channel_id: 'other' })), []);
  assert.match(d.response.data.content, /not allowed in this channel/);
  assert.equal(d.ops.length, 0);
  [d] = await run('70-research-commands.json', 'Decide', rnodes(cmd('research', { objective: 'x'.repeat(20) }, { user_id: 'stranger' })), []);
  assert.match(d.response.data.content, /not allowed/);
  [d] = await run('70-research-commands.json', 'Decide', rnodes(cmd('system', {}, { sub: 'pause' })), []);
  assert.match(d.response.data.content, /Only an owner/);
  [d] = await run('70-research-commands.json', 'Decide', rnodes(cmd('system', {}, { sub: 'pause', user_id: 'owner1' })), []);
  assert.deepEqual(d.ops[0].row, { setting_key: 'system_paused', value: 'true' });
  const paused = { ...rnodes(cmd('research', { objective: 'x'.repeat(20) })), 'Get settings': [...RS.filter((s) => s.setting_key !== 'system_paused'), { setting_key: 'system_paused', value: 'true' }] };
  [d] = await run('70-research-commands.json', 'Decide', paused, []);
  assert.match(d.response.data.content, /paused/);
  assert.equal(d.ops.length, 0);
});

test('70 Decide: approve_research checks nonce + content hash, then queues 72; outreach send never sends', async () => {
  const [first] = await run('70-research-commands.json', 'Decide', rnodes(cmd('research', { objective: 'Clinics in Pune with paper-based appointment booking' })), []);
  const camp = first.ops.find((o) => o.table === 'research_campaigns').row;
  const ap = first.ops.find((o) => o.table === 'approvals').row;
  const btn = (nonce) => ({ source: 'discord', kind: 'component', parsed: { action: 'approve_research', approval_id: ap.approval_id, nonce }, user_id: 'rev1', guild_id: 'g1', channel_id: 'ch1', idempotency_key: 'i-2' });
  let [d] = await run('70-research-commands.json', 'Decide', rnodes(btn('wrong'), { 'Get campaigns': [camp], 'Get research approvals': [ap] }), []);
  assert.match(d.response.data.content, /stale_nonce/);
  [d] = await run('70-research-commands.json', 'Decide', rnodes(btn(ap.nonce), { 'Get campaigns': [{ ...camp, objective: camp.objective + ' (edited)' }], 'Get research approvals': [ap] }), []);
  assert.match(d.response.data.content, /changed after this card/);
  [d] = await run('70-research-commands.json', 'Decide', rnodes(btn(ap.nonce), { 'Get campaigns': [camp], 'Get research approvals': [ap] }), []);
  assert.equal(d.response.type, 7);
  assert.equal(d.ops.find((o) => o.table === 'research_campaigns').row.status, 'approved');
  assert.deepEqual(d.followups.map((f) => [f.workflow, f.input.action]), [['72-research-start', 'start']]);
  [d] = await run('70-research-commands.json', 'Decide', rnodes(cmd('outreach', { lead_id: 'L-1' }, { sub: 'send', user_id: 'owner1' })), []);
  assert.match(d.response.data.content, /Nothing was sent/);
  assert.equal(d.ops.length + d.followups.length, 0);
});
