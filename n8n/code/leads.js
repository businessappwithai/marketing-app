'use strict';
// Lead-research logic shared by workflows 70–77 (docs/architecture/11-lead-research.md).
// Pure functions: campaign validation, budgets, organization dedupe keys, the evidence rule,
// weighted scoring, approval content hashing, outreach claim checks, provider response parsing,
// and Discord cards. No I/O.

// ---- BEGIN SHARED leads ----
const __lcrypto = require('crypto');

const LEAD_WEIGHTS = { evidence_quality: 0.3, business_pain: 0.2, appwithai_fit: 0.25, commercial_intent: 0.15, reachability: 0.1 };
const SIGNALS = ['expansion', 'manual_processes', 'hiring', 'regulatory_change', 'procurement', 'customer_complaints', 'technology_gaps', 'growth_funding', 'industry_directory', 'job_posting'];

function __lsha(s) {
  return __lcrypto.createHash('sha256').update(String(s)).digest('hex');
}

// Deterministic JSON (sorted keys) so the same content always hashes the same.
function stableStringify(v) {
  if (v === null || typeof v !== 'object') return JSON.stringify(v === undefined ? null : v);
  if (Array.isArray(v)) return '[' + v.map(stableStringify).join(',') + ']';
  return '{' + Object.keys(v).sort().filter((k) => v[k] !== undefined).map((k) => JSON.stringify(k) + ':' + stableStringify(v[k])).join(',') + '}';
}

// Binds an approval to the exact content approved. Re-computed before acting.
function approvalContentHash(content) {
  return __lsha(stableStringify(content));
}

// The part of a campaign a research approval covers (what will be sent to the provider and what it may cost).
function campaignApprovalContent(c) {
  return {
    campaign_id: c.campaign_id, objective: c.objective, industries: c.industries, geographies: c.geographies, icp: c.icp,
    provider: c.provider, agent_id: c.agent_id, prompt: c.prompt, cost_ceiling_usd: Number(c.cost_ceiling_usd || 0),
  };
}

function __clip(s, n) {
  return String(s == null ? '' : s).replace(/[\u0000-\u001f]+/g, ' ').trim().slice(0, n);
}

/**
 * Validates a /research command. opts: {objective, industries, geographies, icp, name, cost_ceiling}.
 * S: settings map. Returns {error} or {campaign}.
 */
function validateCampaignCommand(opts, S, ctx) {
  const o = opts || {};
  const objective = __clip(o.objective, 1000);
  if (objective.length < 15) return { error: 'objective must describe the market in at least 15 characters' };
  if (/password|cookie|captcha|login/i.test(objective)) return { error: 'research objectives must not involve credentials, logins or CAPTCHAs' };
  const defCeiling = Number(S.research_default_cost_ceiling_usd || 10);
  const ceiling = o.cost_ceiling === undefined || o.cost_ceiling === '' ? defCeiling : Number(o.cost_ceiling);
  if (!Number.isFinite(ceiling) || ceiling <= 0) return { error: 'cost_ceiling must be a positive number (USD)' };
  if (ceiling > Number(S.research_monthly_budget_usd || 100)) return { error: `cost_ceiling exceeds the monthly budget (${S.research_monthly_budget_usd} USD)` };
  const now = ctx.now || new Date().toISOString();
  const campaign = {
    campaign_id: ctx.campaign_id,
    name: __clip(o.name, 120) || objective.slice(0, 60),
    objective,
    industries: __clip(o.industries, 300),
    geographies: __clip(o.geographies, 300),
    icp: __clip(o.icp, 600),
    provider: String(S.research_provider || 'gemini_deep_research'),
    agent_id: String(S.research_agent_id || ''),
    prompt: '',
    requested_by: String(ctx.user_id || ''),
    guild_id: String(ctx.guild_id || ''),
    channel_id: String(ctx.channel_id || ''),
    cost_ceiling_usd: ceiling,
    cost_estimate_usd: Number(S.research_cost_estimate_usd || 5),
    cost_actual_usd: 0,
    parent_lead_id: String(ctx.parent_lead_id || ''),
    status: 'awaiting_approval',
    status_reason: '',
    interaction_id: '',
    created_at: now, approved_at: null, started_at: null, completed_at: null, updated_at: now,
  };
  return { campaign };
}

function renderResearchPrompt(template, c) {
  const body = String(template || '').replace(/^---\n[\s\S]*?\n---\n?/, '').trim();
  const v = { objective: c.objective, industries: c.industries || 'any', geographies: c.geographies || 'any', icp: c.icp || 'not specified' };
  return body.replace(/\{\{(\w+)\}\}/g, (m, k) => (k in v ? String(v[k]) : m));
}

// Month-to-date provider spend (actual where known, else estimate) for campaigns that started.
function budgetCheck(campaigns, estimate, monthlyBudget, nowIso) {
  const month = String(nowIso || new Date().toISOString()).slice(0, 7);
  const spent = (campaigns || [])
    .filter((c) => c.started_at && String(c.started_at).slice(0, 7) === month)
    .reduce((s, c) => s + Number(c.cost_actual_usd || c.cost_estimate_usd || 0), 0);
  const budget = Number(monthlyBudget || 0);
  return { month, spent: Math.round(spent * 100) / 100, budget, over_budget: spent + Number(estimate || 0) > budget };
}

const ORG_SUFFIXES = /\b(inc|incorporated|ltd|limited|llc|llp|plc|gmbh|ag|sa|sas|bv|nv|pvt|private|pte|co|corp|corporation|company|group|holdings)\b\.?/g;

function normalizeOrgName(name) {
  return String(name || '').toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
    .replace(/&/g, ' and ').replace(/[^a-z0-9 ]+/g, ' ').replace(ORG_SUFFIXES, ' ').replace(/\s+/g, ' ').trim();
}

function domainOf(url) {
  try {
    const u = new URL(/^https?:\/\//i.test(String(url)) ? String(url) : `https://${url}`);
    return u.hostname.toLowerCase().replace(/^www\./, '');
  } catch (e) {
    return '';
  }
}

// Organization key: website domain when known (stable across spellings), else normalized name.
function orgKey(name, website) {
  const d = website ? domainOf(website) : '';
  return 'O-' + __lsha(d ? `domain:${d}` : `name:${normalizeOrgName(name)}`).slice(0, 20);
}

function leadIdFor(orgKeyValue) {
  return 'L-' + __lsha(orgKeyValue).slice(0, 20);
}

function evidenceIdFor(leadId, url, claim) {
  return 'E-' + __lsha(`${leadId}|${url}|${String(claim).toLowerCase().trim()}`).slice(0, 20);
}

/**
 * Evidence rule (spec §8): named organization + business problem + at least one direct source,
 * or two independent (different domains) indirect sources. Inferences and non-https URLs do not count.
 */
function checkEvidence(c) {
  if (!c || String(c.organization || '').trim().length < 2) return { ok: false, reason: 'no named organization' };
  if (String(c.problem || '').trim().length < 5) return { ok: false, reason: 'no business problem stated' };
  const ev = (c.evidence || []).filter((e) => e && /^https:\/\/[^\s]+\.[^\s]+/.test(String(e.url || '')) && !e.is_inference);
  if (!ev.length) return { ok: false, reason: 'no verifiable evidence URL' };
  if (ev.some((e) => e.source_type === 'direct')) return { ok: true, reason: 'direct source' };
  const domains = new Set(ev.filter((e) => e.source_type === 'indirect').map((e) => domainOf(e.url)).filter(Boolean));
  if (domains.size >= 2) return { ok: true, reason: `${domains.size} independent indirect sources` };
  return { ok: false, reason: 'needs one direct or two independent indirect sources' };
}

function weightedScore(components) {
  let total = 0;
  for (const [k, w] of Object.entries(LEAD_WEIGHTS)) {
    const v = Math.max(0, Math.min(100, Number((components || {})[k]) || 0));
    total += v * w;
  }
  return Math.round(total);
}

// Bands (spec §8). Missing evidence can never be overridden by a score.
function leadBand(score, evidenceOk) {
  if (!evidenceOk) return 'quarantined';
  if (score >= 80) return 'high_priority';
  if (score >= 65) return 'review';
  if (score >= 40) return 'research_only';
  return 'rejected';
}

// Outreach drafts: every claim must cite evidence of THIS lead; returns a list of problems.
function checkOutreachClaims(draft, evidenceIds, appwithaiUrl) {
  const ids = new Set(evidenceIds || []);
  const problems = [];
  for (const c of (draft && draft.claims) || []) {
    if (!ids.has(c.evidence_id)) problems.push(`unsupported claim: "${String(c.text).slice(0, 80)}" (${c.evidence_id || 'no evidence id'})`);
  }
  const body = String((draft && draft.body) || '');
  const urls = body.match(/https?:\/\/[^\s)>\]]+/g) || [];
  for (const u of urls) if (!appwithaiUrl || !u.startsWith(String(appwithaiUrl).replace(/\/$/, ''))) problems.push(`unexpected link in body: ${u}`);
  if (!/unsubscribe|opt[ -]?out|not interested|no further/i.test(body)) problems.push('missing opt-out sentence');
  return problems;
}

/**
 * Normalizes a Gemini Interactions API response (create or GET). Tolerant of field naming,
 * because the managed Deep Research agent is Preview: {id, status, text, citations[], usage, error}.
 */
function parseResearchInteraction(res) {
  const r = res || {};
  const id = String(r.id || r.name || r.interaction_id || '').split('/').pop();
  const raw = String(r.status || r.state || '').toLowerCase();
  const status = /complete|succeed|done/.test(raw) ? 'completed'
    : /fail|error/.test(raw) ? 'failed'
      : /cancel/.test(raw) ? 'cancelled'
        : /progress|running|pending|queued|active|created/.test(raw) ? 'in_progress' : (raw ? 'unknown' : 'in_progress');
  const outputs = Array.isArray(r.outputs) ? r.outputs : Array.isArray(r.output) ? r.output : [];
  const texts = [];
  const citations = [];
  const seen = new Set();
  const addCite = (a) => {
    const url = a && (a.url || a.uri || (a.web && a.web.uri) || a.source);
    if (!url || seen.has(url)) return;
    seen.add(url);
    citations.push({ url: String(url), title: String(a.title || (a.web && a.web.title) || '') });
  };
  for (const o of outputs) {
    if (o && typeof o.text === 'string') texts.push(o.text);
    for (const a of (o && (o.annotations || o.citations)) || []) addCite(a);
    for (const p of (o && o.content && o.content.parts) || []) if (typeof p.text === 'string') texts.push(p.text);
  }
  for (const a of r.citations || r.annotations || []) addCite(a);
  const err = r.error ? String(r.error.message || r.error) : '';
  return { id, status: err && status !== 'completed' ? 'failed' : status, raw_status: raw, text: texts.join('\n\n'), citations, usage: r.usage || r.usage_metadata || r.usageMetadata || null, error: err };
}

function hasRole(userId, idsCsv) {
  return String(idsCsv || '').split(',').map((x) => x.trim()).filter(Boolean).includes(String(userId));
}

// Server/channel allowlists (spec §14). Empty or placeholder settings deny everything.
function discordContextAllowed(guildId, channelId, S) {
  const list = (v) => String(v || '').split(',').map((x) => x.trim()).filter((x) => x && !x.startsWith('REPLACE'));
  const guilds = list(S.discord_guild_ids);
  const channels = list(S.discord_command_channel_ids);
  if (!guilds.length || !channels.length) return 'guild/channel allowlist not configured';
  if (!guilds.includes(String(guildId))) return 'this server is not allowed';
  if (!channels.includes(String(channelId))) return 'commands are not allowed in this channel';
  return '';
}

function __btn(style, label, customId) {
  return { type: 2, style, label, custom_id: customId };
}

function buildPlanCard(c, approval, budget, buildId) {
  const over = budget && budget.over_budget;
  return {
    content: `:mag: **Research plan \`${c.campaign_id}\`** requested by <@${c.requested_by}>${over ? '\n:warning: **Over the monthly budget: owner approval required.**' : ''}`,
    embeds: [{
      title: c.name.slice(0, 250),
      description: c.objective.slice(0, 1500),
      fields: [
        { name: 'Industries', value: c.industries || 'any', inline: true },
        { name: 'Geographies', value: c.geographies || 'any', inline: true },
        { name: 'Provider', value: `${c.provider} · ${c.agent_id}`.slice(0, 1000), inline: false },
        { name: 'Cost', value: `estimate ${c.cost_estimate_usd} USD · ceiling ${c.cost_ceiling_usd} USD${budget ? ` · month ${budget.spent}/${budget.budget} USD` : ''}`, inline: false },
        { name: 'Content hash', value: `\`${String(approval.content_hash).slice(0, 16)}\``, inline: true },
      ],
    }],
    components: [{ type: 1, components: [
      __btn(3, 'Approve research', buildId('approve_research', approval.approval_id, approval.nonce)),
      __btn(4, 'Reject', buildId('reject_research', approval.approval_id, approval.nonce)),
    ] }],
    allowed_mentions: { parse: [] },
  };
}

function buildLeadCard(lead, evidence, approval, buildId) {
  const ev = (evidence || []).slice(0, 5).map((e, i) => `${i + 1}. ${String(e.claim).slice(0, 140)} — <${e.url}>`).join('\n') || '_none_';
  return {
    content: `:office: **Lead \`${lead.lead_id}\`** · ${lead.band} · **${lead.score_total}/100**`,
    embeds: [{
      title: String(lead.organization).slice(0, 250),
      description: String(lead.problem).slice(0, 1000),
      fields: [
        { name: 'Signal', value: String(lead.intent_signal || lead.signals || '—').slice(0, 1000), inline: false },
        { name: 'Score', value: `evidence ${lead.score_evidence} · pain ${lead.score_pain} · fit ${lead.score_fit} · intent ${lead.score_intent} · reach ${lead.score_reach}`, inline: false },
        { name: 'Why', value: String(lead.score_reasons || '—').slice(0, 1000), inline: false },
        { name: 'Evidence', value: ev.slice(0, 1024), inline: false },
      ],
    }],
    components: [{ type: 1, components: [
      __btn(3, 'Approve lead', buildId('approve_lead', approval.approval_id, approval.nonce)),
      __btn(2, 'Research more', buildId('more_research', approval.approval_id, approval.nonce)),
      __btn(4, 'Reject', buildId('reject_lead', approval.approval_id, approval.nonce)),
    ] }],
    allowed_mentions: { parse: [] },
  };
}
// Approval rows for research entities (shared `approvals` table; entity_type ≠ '' marks them).
function newApproval(entityType, entityId, requestedAction, contentHash, ttlHours, channelId, nowIso, fixedId) {
  const now = nowIso || new Date().toISOString();
  return {
    approval_id: fixedId || __lcrypto.randomUUID(), posting_key: '', proposal_id: '', discord_message_id: '', discord_channel_id: String(channelId || ''),
    action: '', status: 'pending', nonce: __lcrypto.randomBytes(9).toString('hex'), decided_by: '', decided_at: null,
    expires_at: new Date(Date.parse(now) + Number(ttlHours || 72) * 3600000).toISOString(), snooze_until: null,
    entity_type: entityType, entity_id: entityId, requested_action: requestedAction, content_hash: contentHash || '', reason: '', created_at: now,
  };
}

// Full updated approval row; a fresh nonce makes every older button stale (one approval = one action).
function decideApproval(approval, status, action, userId, nowIso, reason) {
  return { ...approval, status, action, decided_by: String(userId || ''), decided_at: nowIso || new Date().toISOString(), reason: String(reason || approval.reason || '').slice(0, 300), nonce: __lcrypto.randomBytes(9).toString('hex') };
}

const RESEARCH_COMMANDS = ['research', 'research-status', 'research-cancel', 'leads', 'lead', 'outreach', 'system'];
const RESEARCH_ACTIONS = ['approve_research', 'reject_research', 'approve_lead', 'reject_lead', 'more_research', 'approve_brief', 'reject_brief', 'approve_outreach', 'reject_outreach'];
// ---- END SHARED leads ----

module.exports = {
  LEAD_WEIGHTS, SIGNALS, stableStringify, approvalContentHash, campaignApprovalContent, validateCampaignCommand, renderResearchPrompt,
  budgetCheck, normalizeOrgName, domainOf, orgKey, leadIdFor, evidenceIdFor, checkEvidence, weightedScore, leadBand,
  checkOutreachClaims, parseResearchInteraction, hasRole, discordContextAllowed, buildPlanCard, buildLeadCard,
  newApproval, decideApproval, RESEARCH_COMMANDS, RESEARCH_ACTIONS,
};
