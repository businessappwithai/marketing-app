'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const L = require('../leads.js');
const { buildCustomId, parseCustomId } = require('../discord-verify.js');

const S = { research_default_cost_ceiling_usd: '10', research_monthly_budget_usd: '100', research_provider: 'gemini_deep_research', research_agent_id: 'deep-research-preview-04-2026', research_cost_estimate_usd: '5' };

test('campaign validation: bounds, defaults and credential guard', () => {
  const ctx = { campaign_id: 'C-1', user_id: '42', guild_id: 'g', channel_id: 'c', now: '2027-01-10T00:00:00.000Z' };
  assert.match(L.validateCampaignCommand({ objective: 'short' }, S, ctx).error, /15 characters/);
  assert.match(L.validateCampaignCommand({ objective: 'Find companies, use my login cookie to check' }, S, ctx).error, /credentials/);
  assert.match(L.validateCampaignCommand({ objective: 'Logistics firms expanding warehouses in Kerala', cost_ceiling: 500 }, S, ctx).error, /monthly budget/);
  const { campaign } = L.validateCampaignCommand({ objective: 'Logistics firms expanding warehouses in Kerala', industries: 'logistics' }, S, ctx);
  assert.equal(campaign.cost_ceiling_usd, 10);
  assert.equal(campaign.status, 'awaiting_approval');
  assert.equal(campaign.agent_id, 'deep-research-preview-04-2026');
});

test('approval content hash is stable and changes with content', () => {
  const a = L.approvalContentHash({ b: 1, a: [1, { y: 2, x: 1 }] });
  assert.equal(a, L.approvalContentHash({ a: [1, { x: 1, y: 2 }], b: 1 }));
  assert.notEqual(a, L.approvalContentHash({ a: [1, { x: 1, y: 3 }], b: 1 }));
});

test('research prompt template is filled', () => {
  const p = L.renderResearchPrompt('---\nprompt: x\n---\nObjective: {{objective}} / {{industries}} / {{unknown}}', { objective: 'O', industries: '' });
  assert.equal(p, 'Objective: O / any / {{unknown}}');
});

test('budget check counts month-to-date spend', () => {
  const b = L.budgetCheck([{ started_at: '2027-01-02T00:00:00Z', cost_actual_usd: 60 }, { started_at: '2026-12-30T00:00:00Z', cost_actual_usd: 90 }, { started_at: null, cost_estimate_usd: 5 }], 45, 100, '2027-01-10T00:00:00Z');
  assert.equal(b.spent, 60);
  assert.equal(b.over_budget, true);
  assert.equal(L.budgetCheck([], 5, 100, '2027-01-10T00:00:00Z').over_budget, false);
});

test('organization dedupe keys prefer domain, normalize names', () => {
  assert.equal(L.normalizeOrgName('Acme Traders Pvt. Ltd.'), 'acme traders');
  assert.equal(L.orgKey('Acme', 'https://www.acme.example/about'), L.orgKey('ACME Corp', 'acme.example'));
  assert.equal(L.orgKey('Acme Traders Pvt Ltd'), L.orgKey('acme traders'));
  assert.match(L.leadIdFor(L.orgKey('x')), /^L-[0-9a-f]{20}$/);
});

test('evidence rule: one direct or two independent indirect, no inferences', () => {
  const base = { organization: 'Acme', problem: 'Approvals by email across 3 sites' };
  assert.equal(L.checkEvidence({ ...base, evidence: [] }).ok, false);
  assert.equal(L.checkEvidence({ ...base, organization: '' , evidence: [{ url: 'https://a.example/x', source_type: 'direct' }] }).reason, 'no named organization');
  assert.equal(L.checkEvidence({ ...base, evidence: [{ url: 'https://a.example/x', source_type: 'direct' }] }).ok, true);
  assert.equal(L.checkEvidence({ ...base, evidence: [{ url: 'https://a.example/x', source_type: 'direct', is_inference: true }] }).ok, false);
  assert.equal(L.checkEvidence({ ...base, evidence: [{ url: 'http://a.example/x', source_type: 'direct' }] }).ok, false);
  assert.equal(L.checkEvidence({ ...base, evidence: [{ url: 'https://news.example/1', source_type: 'indirect' }, { url: 'https://news.example/2', source_type: 'indirect' }] }).ok, false);
  assert.equal(L.checkEvidence({ ...base, evidence: [{ url: 'https://news.example/1', source_type: 'indirect' }, { url: 'https://other.example/2', source_type: 'indirect' }] }).ok, true);
});

test('weighted score and bands; missing evidence is never overridden', () => {
  const s = L.weightedScore({ evidence_quality: 100, business_pain: 100, appwithai_fit: 100, commercial_intent: 100, reachability: 100 });
  assert.equal(s, 100);
  assert.equal(L.weightedScore({ evidence_quality: 80, business_pain: 70, appwithai_fit: 90, commercial_intent: 50, reachability: 60 }), 74);
  assert.equal(L.leadBand(95, false), 'quarantined');
  assert.equal(L.leadBand(80, true), 'high_priority');
  assert.equal(L.leadBand(65, true), 'review');
  assert.equal(L.leadBand(40, true), 'research_only');
  assert.equal(L.leadBand(39, true), 'rejected');
});

test('outreach claim check', () => {
  const ok = { body: 'Hello, we read that you opened two warehouses. See https://appwithai.example/demo . Reply "not interested" to opt out.', claims: [{ text: 'opened two warehouses', evidence_id: 'E-1' }] };
  assert.deepEqual(L.checkOutreachClaims(ok, ['E-1'], 'https://appwithai.example'), []);
  const bad = { body: 'Hi! Visit https://evil.example', claims: [{ text: 'you have 500 staff', evidence_id: 'E-9' }] };
  const p = L.checkOutreachClaims(bad, ['E-1'], 'https://appwithai.example');
  assert.equal(p.length, 3);
});

test('research interaction parsing (create, running, completed, failed)', () => {
  assert.deepEqual(L.parseResearchInteraction({ name: 'projects/p/locations/global/interactions/abc123', status: 'IN_PROGRESS' }).id, 'abc123');
  assert.equal(L.parseResearchInteraction({ id: 'x', status: 'in_progress' }).status, 'in_progress');
  const done = L.parseResearchInteraction({ id: 'x', status: 'completed', outputs: [{ type: 'text', text: 'Report', annotations: [{ url: 'https://a.example', title: 'A' }, { url: 'https://a.example' }] }], usage: { total_tokens: 10 } });
  assert.equal(done.status, 'completed');
  assert.equal(done.text, 'Report');
  assert.deepEqual(done.citations, [{ url: 'https://a.example', title: 'A' }]);
  assert.equal(L.parseResearchInteraction({ id: 'x', status: 'running', error: { message: 'quota' } }).status, 'failed');
  assert.equal(L.parseResearchInteraction({ id: 'x', status: 'cancelled' }).status, 'cancelled');
});

test('discord allowlists and roles', () => {
  const s = { discord_guild_ids: 'g1', discord_command_channel_ids: 'c1,c2' };
  assert.equal(L.discordContextAllowed('g1', 'c2', s), '');
  assert.match(L.discordContextAllowed('g2', 'c1', s), /server/);
  assert.match(L.discordContextAllowed('g1', 'c1', { discord_guild_ids: 'REPLACE_X', discord_command_channel_ids: 'c1' }), /not configured/);
  assert.equal(L.hasRole('5', '1, 5'), true);
  assert.equal(L.hasRole('6', ''), false);
});

test('cards carry valid custom ids', () => {
  const approval = { approval_id: '123e4567-e89b-12d3-a456-426614174000', nonce: 'abcdef0123456789ab', content_hash: 'f'.repeat(64) };
  const c = { campaign_id: 'C-1', name: 'n', objective: 'o', requested_by: '1', provider: 'p', agent_id: 'a', cost_estimate_usd: 5, cost_ceiling_usd: 10 };
  const card = L.buildPlanCard(c, approval, { spent: 1, budget: 100, over_budget: false }, buildCustomId);
  for (const b of card.components[0].components) assert.ok(parseCustomId(b.custom_id));
  const lead = { lead_id: 'L-1', organization: 'Acme', problem: 'p', band: 'review', score_total: 70 };
  const lc = L.buildLeadCard(lead, [{ claim: 'c', url: 'https://a.example' }], approval, buildCustomId);
  assert.equal(lc.components[0].components.length, 3);
  for (const b of lc.components[0].components) assert.ok(b.custom_id.length <= 100 && parseCustomId(b.custom_id));
});
