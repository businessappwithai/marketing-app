// Lead-research workflows 70–77 (docs/architecture/11-lead-research.md).
// Same architecture as the job pipeline: n8n queue mode, Data Tables as system of record,
// on-prem OpenClaw (`jobs` agent) for extraction/scoring/writing, Discord for every approval,
// artifacts volume for files. The only external AI call is the research provider (Gemini).
import { TABLE_NAMES } from '../lib/wf.mjs';

const RESEARCH_TABLES = ['research_campaigns', 'research_interactions', 'research_reports', 'organizations', 'leads', 'lead_evidence', 'solution_hypotheses', 'outreach', 'approvals', 'settings', 'audit_events'];

export function buildResearchWorkflows({ Workflow, CRED, schema, prompt, PROFILE, OC_CHAT, SETTING, TABLE_KEYS }) {
  const out = [];
  const truthy = (expr) => ({ conditions: { options: { caseSensitive: true, typeValidation: 'loose' }, combinator: 'and', conditions: [{ leftValue: `={{ !!(${expr}) }}`, rightValue: true, operator: { type: 'boolean', operation: 'true', singleValue: true } }] }, options: {} });
  const switchOn = (expr, values) => ({ rules: { values: values.map((v) => ({ conditions: { options: { caseSensitive: true, typeValidation: 'strict' }, combinator: 'and', conditions: [{ leftValue: `={{ ${expr} }}`, rightValue: v, operator: { type: 'string', operation: 'equals' } }] }, renameOutput: true, outputKey: v })) }, options: {} });
  for (const t of RESEARCH_TABLES) if (!TABLE_NAMES.includes(t)) throw new Error(`research table ${t} missing from config/data-tables.json`);

  // ==========================================================================
  // 71 Apply record changes — the single writer for research records.
  // Input: { ops: [{table,row}], audit: {actor, action, correlation_id}, followups: [{workflow, input}], discord: [{channel, message}] }
  // Rows are complete records (callers merge with the stored row), so upserts never blank columns.
  // ==========================================================================
  {
    const w = new Workflow('71-apply-changes', '71 Research · apply record changes');
    w.add('When called', 'n8n-nodes-base.executeWorkflowTrigger', 1.1, { inputSource: 'passthrough' });
    w.code('Split ops', [], async function () {
      const out = [];
      const crypto = require('crypto');
      const allowed = __TABLES__;
      for (const { json: j } of $('When called').all()) {
        const a = j.audit || {};
        const at = new Date().toISOString();
        for (const op of j.ops || []) {
          if (!op || !allowed.includes(op.table) || !op.row) continue;
          out.push({ json: { table: op.table, row: op.row } });
          if (op.table === 'audit_events') continue;
          const keyCol = __KEYS__[op.table];
          out.push({ json: { table: 'audit_events', row: {
            event_id: `EV-${crypto.randomUUID()}`, actor: String(a.actor || 'system'), action: String(op.audit_action || a.action || 'upsert'),
            entity_type: op.table, entity_id: String(op.row[keyCol] || ''), before_json: op.before ? JSON.stringify(op.before).slice(0, 4000) : '',
            after_json: JSON.stringify(op.row).slice(0, 4000), correlation_id: String(a.correlation_id || ''), at,
          } } });
        }
      }
      return out;
    }, { inject: { TABLES: RESEARCH_TABLES, KEYS: TABLE_KEYS } });
    w.add('Route ops', 'n8n-nodes-base.switch', 3, switchOn('$json.table', RESEARCH_TABLES), { lane: 0 });
    RESEARCH_TABLES.forEach((t, i) => {
      w.dtUpsert(`Upsert ${t}`, t, TABLE_KEYS[t], '$json.row', { lane: i % 4 });
      w.connect('Route ops', `Upsert ${t}`, i);
    });
    w.code('Split followups', [], async function () {
      return $('When called').all().flatMap((i) => (i.json.followups || []).map((f) => ({ json: { ...(f.input || {}), __workflow: f.workflow } })));
    }, { lane: 5 });
    const FOLLOW = ['72-research-start', '74-lead-extraction', '75-appwithai-brief', '76-outreach-draft'];
    w.add('Route followups', 'n8n-nodes-base.switch', 3, switchOn('$json.__workflow', FOLLOW), { lane: 5 });
    FOLLOW.forEach((f, i) => {
      w.execWf(`Run ${f}`, f, { wait: false }, { lane: 5 + i });
      w.connect('Route followups', `Run ${f}`, i);
    });
    w.code('Split messages', [], async function () {
      return $('When called').all().flatMap((i) => (i.json.discord || []).filter((m) => m && m.channel && !String(m.channel).startsWith('REPLACE')).map((m) => ({ json: m })));
    }, { lane: 9 });
    w.discord('Post to Discord', '$json.channel', '$json.message', { lane: 9, onError: 'continueRegularOutput' });
    w.chain('When called', 'Split ops', 'Route ops');
    w.connect('When called', 'Split followups');
    w.chain('Split followups', 'Route followups');
    w.connect('When called', 'Split messages');
    w.chain('Split messages', 'Post to Discord');
    out.push(w);
  }

  // ==========================================================================
  // 70 Research commands — Discord slash commands/buttons (called by 50) and the signed
  // OpenClaw command webhook. Must answer within 3 s: all slow work is a followup.
  // ==========================================================================
  {
    const w = new Workflow('70-research-commands', '70 Research · commands & decisions');
    w.add('From Discord (50)', 'n8n-nodes-base.executeWorkflowTrigger', 1.1, { inputSource: 'passthrough' });
    w.add('OpenClaw command webhook', 'n8n-nodes-base.webhook', 2, { httpMethod: 'POST', path: 'research/command', authentication: 'headerAuth', responseMode: 'responseNode', options: {} },
      { webhookId: 'research-command', credentials: { httpHeaderAuth: { id: '', name: CRED.researchWebhook.name } }, lane: 1 });
    w.code('Webhook input', [], async function () {
      // Header auth (n8n credential) + freshness + idempotency key: replays map to the same campaign id.
      const j = $input.first().json;
      const h = j.headers || {};
      const b = j.body || {};
      const ts = Number(h['x-timestamp'] || 0);
      const key = String(h['x-idempotency-key'] || '');
      let error = '';
      if (!ts || Math.abs(Date.now() / 1000 - ts) > 300) error = 'stale or missing X-Timestamp';
      else if (!/^[A-Za-z0-9_-]{8,64}$/.test(key)) error = 'missing X-Idempotency-Key (8-64 chars [A-Za-z0-9_-])';
      else if (!['research', 'research-status', 'leads'].includes(b.command)) error = 'only research, research-status and leads are allowed from OpenClaw';
      return [{ json: { source: 'openclaw', error, kind: 'command', command: b.command, sub: '', opts: b.options || {}, user_id: String(b.user_id || ''), guild_id: String(b.guild_id || ''), channel_id: String(b.channel_id || ''), idempotency_key: key, parsed: null } }];
    }, { lane: 1 });
    w.code('Discord input', [], async function () {
      const j = $input.first().json;
      const i = j.interaction || {};
      let command = '';
      let sub = '';
      let opts = {};
      if (j.kind === 'command') {
        command = i.data.name;
        const o = (i.data && i.data.options) || [];
        if (o[0] && (o[0].type === 1 || o[0].type === 2)) {
          sub = o[0].name;
          opts = Object.fromEntries((o[0].options || []).map((x) => [x.name, x.value]));
        } else {
          opts = Object.fromEntries(o.map((x) => [x.name, x.value]));
        }
      }
      return [{ json: { source: 'discord', error: '', kind: j.kind, command, sub, opts, parsed: j.parsed || null, user_id: String(j.user_id || ''), guild_id: String(i.guild_id || ''), channel_id: String(i.channel_id || ''), idempotency_key: String(i.id || '') } }];
    });
    w.code('Input', [], async function () {
      return [$input.first()];
    });
    w.dtGet('Get settings', 'settings', [], { executeOnce: true });
    w.dtGet('Get campaigns', 'research_campaigns', [], { executeOnce: true });
    w.dtGet('Get leads', 'leads', [], { executeOnce: true });
    w.dtGet('Get research approvals', 'approvals', [['entity_type', 'isNotEmpty']], { executeOnce: true });
    w.dtGet('Get lead evidence', 'lead_evidence', [['lead_id', 'eq', "={{ $('Input').first().json.opts.lead_id || '__none__' }}"]], { executeOnce: true });
    w.dtGet('Get hypotheses', 'solution_hypotheses', [], { executeOnce: true });
    w.dtGet('Get outreach', 'outreach', [], { executeOnce: true });
    w.code('Decide', ['leads', 'discord-verify'], async function () {
      const S = Object.fromEntries($('Get settings').all().map((i) => [i.json.setting_key, String(i.json.value ?? '')]));
      const inp = $('Input').first().json;
      const now = new Date().toISOString();
      const all = (n) => $(n).all().map((i) => i.json).filter((r) => Object.keys(r).length);
      const campaigns = all('Get campaigns').filter((c) => c.campaign_id);
      const leads = all('Get leads').filter((l) => l.lead_id);
      const approvals = all('Get research approvals').filter((a) => a.approval_id);
      const hyps = all('Get hypotheses').filter((h) => h.hypothesis_id);
      const outreachRows = all('Get outreach').filter((o) => o.outreach_id);
      const evidence = all('Get lead evidence').filter((e) => e.evidence_id);
      const uid = inp.user_id;
      const isOwner = hasRole(uid, S.discord_owner_ids);
      const isReviewer = isOwner || hasRole(uid, S.discord_approver_ids);
      const paused = S.system_paused === 'true';
      const leadsChannel = S.discord_channel_leads;
      const ops = [];
      const followups = [];
      const discord = [];
      const audit = { actor: `discord:${uid || inp.source}`, action: `${inp.command || (inp.parsed && inp.parsed.action) || 'unknown'}${inp.sub ? ':' + inp.sub : ''}`, correlation_id: inp.idempotency_key };
      const eph = (content, extra) => ({ type: 4, data: { content: String(content).slice(0, 1900), flags: 64, allowed_mentions: { parse: [] }, ...(extra || {}) } });
      const update = (content) => ({ type: 7, data: { content: String(content).slice(0, 1900), embeds: [], components: [], allowed_mentions: { parse: [] } } });
      const done = (response, extra) => [{ json: { response, ops, followups, discord, audit, source: inp.source, http_status: 200, ...(extra || {}) } }];
      const put = (table, row, before) => ops.push({ table, row, before: before || null });
      const latestHyp = (leadId) => hyps.filter((h) => h.lead_id === leadId).sort((a, b) => Number(b.version || 0) - Number(a.version || 0))[0];
      const mutating = ['research', 'research-cancel', 'lead', 'outreach', 'approve_research', 'approve_lead', 'more_research', 'approve_brief', 'approve_outreach'];

      if (inp.error) return done({ error: inp.error }, { http_status: 400 });
      if (inp.source === 'discord') {
        const ctxErr = discordContextAllowed(inp.guild_id, inp.channel_id, S);
        if (ctxErr) return done(eph(`Not allowed: ${ctxErr}.`));
        if (!isReviewer) return done(eph('You are not allowed to use research commands.'));
      }
      const what = inp.kind === 'component' ? inp.parsed.action : inp.command;
      if (paused && mutating.includes(what) && !(inp.command === 'system')) return done(eph(':pause_button: The system is paused (`/system resume` to continue).'));

      // New campaign (also used for follow-up research on a lead). Idempotent per interaction/idempotency key.
      const startCampaign = (opts, parentLead) => {
        const crypto = require('crypto');
        const campaign_id = 'C-' + crypto.createHash('sha256').update(`${inp.source}|${inp.idempotency_key}|${parentLead ? parentLead.lead_id : ''}`).digest('hex').slice(0, 12);
        const existing = campaigns.find((c) => c.campaign_id === campaign_id);
        if (existing) return { existing };
        const v = validateCampaignCommand(opts, S, { campaign_id, user_id: uid, guild_id: inp.guild_id, channel_id: inp.channel_id, now, parent_lead_id: parentLead ? parentLead.lead_id : '' });
        if (v.error) return { error: v.error };
        const c = v.campaign;
        c.prompt = renderResearchPrompt(__RESEARCH_PROMPT__, c);
        const budget = budgetCheck(campaigns, c.cost_estimate_usd, S.research_monthly_budget_usd, now);
        const over = budget.over_budget || c.cost_estimate_usd > c.cost_ceiling_usd;
        const ap = newApproval('campaign', c.campaign_id, over ? 'start_research_owner' : 'start_research', approvalContentHash(campaignApprovalContent(c)), S.approval_ttl_hours, leadsChannel, now);
        put('research_campaigns', c);
        put('approvals', ap);
        return { campaign: c, card: buildPlanCard(c, ap, budget, buildCustomId) };
      };

      if (inp.kind === 'command') {
        const o = inp.opts || {};
        switch (inp.command) {
          case 'research': {
            const r = startCampaign(o, null);
            if (r.error) return done(eph(`Cannot start research: ${r.error}.`), { http_status: 400 });
            if (r.existing) return done(eph(`Campaign \`${r.existing.campaign_id}\` already exists (status ${r.existing.status}).`), { campaign_id: r.existing.campaign_id });
            if (inp.source === 'openclaw') {
              discord.push({ channel: leadsChannel, message: r.card });
              return done({ campaign_id: r.campaign.campaign_id, status: r.campaign.status }, { http_status: 202 });
            }
            return done({ type: 4, data: r.card }, { campaign_id: r.campaign.campaign_id });
          }
          case 'research-status': {
            const list = o.campaign_id ? campaigns.filter((c) => c.campaign_id === o.campaign_id) : campaigns.sort((a, b) => String(b.created_at).localeCompare(String(a.created_at))).slice(0, 8);
            const lines = list.map((c) => `\`${c.campaign_id}\` **${c.status}**${c.status_reason ? ` (${c.status_reason})` : ''} · ${String(c.name).slice(0, 60)} · cost ${c.cost_actual_usd || 0}/${c.cost_ceiling_usd} USD`);
            if (inp.source === 'openclaw') return done({ campaigns: list.map((c) => ({ campaign_id: c.campaign_id, status: c.status, name: c.name })) });
            return done(eph(lines.join('\n') || 'No campaigns yet.'));
          }
          case 'research-cancel': {
            if (!isOwner) return done(eph('Only an owner can cancel research.'));
            const c = campaigns.find((x) => x.campaign_id === o.campaign_id);
            if (!c) return done(eph('Unknown campaign.'));
            if (!['approved', 'researching', 'awaiting_approval'].includes(c.status)) return done(eph(`Campaign is ${c.status}; nothing to cancel.`));
            if (c.status === 'researching' && c.interaction_id) {
              put('research_campaigns', { ...c, status: 'cancelling', updated_at: now }, c);
              followups.push({ workflow: '72-research-start', input: { action: 'cancel', campaign_id: c.campaign_id } });
            } else {
              put('research_campaigns', { ...c, status: 'cancelled', status_reason: `cancelled_by:${uid}`, updated_at: now }, c);
            }
            return done(eph(`:stop_sign: Cancelling \`${c.campaign_id}\`.`));
          }
          case 'leads': {
            const min = Number(o.min_score || 0);
            const list = leads.filter((l) => Number(l.score_total || 0) >= min && (!o.campaign_id || l.campaign_id === o.campaign_id) && (!o.band || l.band === o.band) && (!o.status || l.status === o.status))
              .sort((a, b) => Number(b.score_total || 0) - Number(a.score_total || 0)).slice(0, 15);
            if (inp.source === 'openclaw') return done({ leads: list.map((l) => ({ lead_id: l.lead_id, organization: l.organization, score: l.score_total, band: l.band, status: l.status })) });
            return done(eph(list.map((l) => `\`${l.lead_id}\` **${l.score_total}** ${l.band} · ${l.status} · ${String(l.organization).slice(0, 60)}`).join('\n') || 'No leads match.'));
          }
          case 'lead': {
            const lead = leads.find((l) => l.lead_id === o.lead_id);
            if (!lead) return done(eph('Unknown lead id.'));
            const pending = approvals.find((a) => a.entity_type === 'lead' && a.entity_id === lead.lead_id && a.status === 'pending');
            switch (inp.sub) {
              case 'evidence': {
                const lines = evidence.map((e, i) => `**[${i + 1}] ${e.source_type}** ${String(e.claim).slice(0, 200)}\n<${e.url}> · ${e.publisher || ''} ${e.published_at || ''} · retrieved ${String(e.retrieved_at || '').slice(0, 10)}`);
                return done(eph(`**${lead.organization}** · ${lead.score_total}/100 (${lead.band})\nWhy: ${lead.score_reasons || '—'}\n\n${lines.join('\n') || 'No evidence stored.'}`));
              }
              case 'approve':
              case 'reject': {
                if (!pending) return done(eph(`No pending review for this lead (status ${lead.status}).`));
                const approve = inp.sub === 'approve';
                if (!approve && !o.reason) return done(eph('A rejection reason is required (`reason`).'));
                put('approvals', decideApproval(pending, approve ? 'approved' : 'rejected', approve ? 'approve_lead' : 'reject_lead', uid, now, o.reason), pending);
                put('leads', { ...lead, status: approve ? 'approved' : 'rejected', rejection_reason: approve ? '' : String(o.reason).slice(0, 300), updated_at: now }, lead);
                return done(eph(approve ? ':white_check_mark: Lead approved — an owner can now run `/lead build-appwithai`.' : ':x: Lead rejected.'));
              }
              case 'research-more': {
                const r = startCampaign({ objective: `Follow-up research on ${lead.organization}: verify and deepen evidence for "${lead.problem}"${o.focus ? `; focus: ${o.focus}` : ''}`, name: `Follow-up: ${lead.organization}`, cost_ceiling: o.cost_ceiling }, lead);
                if (r.error) return done(eph(`Cannot start follow-up: ${r.error}.`));
                if (r.existing) return done(eph(`Follow-up \`${r.existing.campaign_id}\` already exists.`));
                return done({ type: 4, data: r.card });
              }
              case 'build-appwithai': {
                if (!isOwner) return done(eph('Only an owner can build an AppWithAI brief.'));
                if (lead.status !== 'approved') return done(eph(`Lead must be approved first (status ${lead.status}).`));
                followups.push({ workflow: '75-appwithai-brief', input: { lead_id: lead.lead_id, requested_by: uid } });
                put('leads', { ...lead, status: 'brief_building', updated_at: now }, lead);
                return done(eph(':hammer_and_wrench: Building the AppWithAI brief — it will be posted for owner approval.'));
              }
              default:
                return done(eph('Unknown /lead subcommand.'));
            }
          }
          case 'outreach': {
            if (!isOwner) return done(eph('Only an owner can use outreach commands.'));
            if (inp.sub === 'send') {
              return done(eph(S.outreach_send_enabled === 'true'
                ? 'No authorized delivery connector is configured yet. Nothing was sent.'
                : ':no_entry: Outreach sending is disabled (`settings.outreach_send_enabled = false`). Nothing was sent.'));
            }
            const lead = leads.find((l) => l.lead_id === o.lead_id);
            const h = lead && latestHyp(lead.lead_id);
            if (!lead || !h) return done(eph('Unknown lead or no solution hypothesis.'));
            if (h.status !== 'brief_approved') return done(eph(`The AppWithAI brief must be approved first (status ${h.status}).`));
            followups.push({ workflow: '76-outreach-draft', input: { lead_id: lead.lead_id, hypothesis_id: h.hypothesis_id, requested_by: uid } });
            return done(eph(':memo: Drafting outreach — it will be posted for owner approval. Sending stays disabled.'));
          }
          case 'system': {
            if (!isOwner) return done(eph('Only an owner can pause or resume the system.'));
            const pause = inp.sub === 'pause';
            put('settings', { setting_key: 'system_paused', value: pause ? 'true' : 'false' });
            if (pause) discord.push({ channel: S.discord_channel_ops, message: { content: `:pause_button: System paused by <@${uid}>: schedules, research starts and external actions are stopped.`, allowed_mentions: { parse: [] } } });
            return done(eph(pause ? ':pause_button: Paused: scheduled research, research starts and all external mutating actions are stopped.' : ':arrow_forward: Resumed.'));
          }
          default:
            return done(eph('Unknown command.'));
        }
      }

      // Buttons on plan / lead / brief / outreach cards.
      const p = inp.parsed;
      const approval = approvals.find((a) => a.approval_id === p.approval_id);
      const err = checkApproval(approval, p, uid, [...String(S.discord_approver_ids || '').split(','), ...String(S.discord_owner_ids || '').split(',')].map((x) => x.trim()).filter(Boolean), now);
      if (err) return done(eph(`Cannot act on this item: ${err}.`));
      const ownerOnly = ['approve_brief', 'reject_brief', 'approve_outreach', 'reject_outreach'].includes(p.action) || approval.requested_action === 'start_research_owner';
      if (ownerOnly && !isOwner) return done(eph('This decision needs an owner.'));
      const who = `<@${uid}>`;
      switch (p.action) {
        case 'approve_research':
        case 'reject_research': {
          const c = campaigns.find((x) => x.campaign_id === approval.entity_id);
          if (!c || c.status !== 'awaiting_approval') return done(eph('Campaign is not awaiting approval.'));
          if (p.action === 'reject_research') {
            put('approvals', decideApproval(approval, 'rejected', 'reject_research', uid, now), approval);
            put('research_campaigns', { ...c, status: 'rejected', status_reason: `rejected_by:${uid}`, updated_at: now }, c);
            return done(update(`:x: Research \`${c.campaign_id}\` rejected by ${who}.`));
          }
          if (approvalContentHash(campaignApprovalContent(c)) !== approval.content_hash) return done(eph('The campaign changed after this card was created; request a new plan.'));
          put('approvals', decideApproval(approval, 'approved', 'start_research', uid, now), approval);
          put('research_campaigns', { ...c, status: 'approved', approved_at: now, updated_at: now }, c);
          followups.push({ workflow: '72-research-start', input: { action: 'start', campaign_id: c.campaign_id, approval_id: approval.approval_id } });
          return done(update(`:white_check_mark: Research \`${c.campaign_id}\` approved by ${who} (ceiling ${c.cost_ceiling_usd} USD). Starting…`));
        }
        case 'approve_lead':
        case 'reject_lead': {
          const lead = leads.find((l) => l.lead_id === approval.entity_id);
          if (!lead) return done(eph('Lead not found.'));
          const ok = p.action === 'approve_lead';
          put('approvals', decideApproval(approval, ok ? 'approved' : 'rejected', p.action, uid, now, ok ? '' : 'rejected via review card'), approval);
          put('leads', { ...lead, status: ok ? 'approved' : 'rejected', rejection_reason: ok ? '' : 'rejected via review card (use /lead reject for a reason)', updated_at: now }, lead);
          return done(update(ok ? `:white_check_mark: **${lead.organization}** approved by ${who}. Next: \`/lead build-appwithai lead_id:${lead.lead_id}\` (owner).` : `:x: **${lead.organization}** rejected by ${who}.`));
        }
        case 'more_research': {
          const lead = leads.find((l) => l.lead_id === approval.entity_id);
          if (!lead) return done(eph('Lead not found.'));
          const r = startCampaign({ objective: `Follow-up research on ${lead.organization}: verify and deepen evidence for "${lead.problem}"`, name: `Follow-up: ${lead.organization}` }, lead);
          if (r.error) return done(eph(`Cannot start follow-up: ${r.error}.`));
          if (r.existing) return done(eph(`Follow-up \`${r.existing.campaign_id}\` already exists.`));
          return done({ type: 4, data: r.card });
        }
        case 'approve_brief':
        case 'reject_brief': {
          const h = hyps.find((x) => x.hypothesis_id === approval.entity_id);
          if (!h || h.status !== 'brief_ready') return done(eph('Brief is not awaiting approval.'));
          if (p.action === 'reject_brief') {
            put('approvals', decideApproval(approval, 'rejected', p.action, uid, now), approval);
            put('solution_hypotheses', { ...h, status: 'brief_rejected', updated_at: now }, h);
            return done(update(`:x: Brief rejected by ${who}.`));
          }
          if (h.brief_hash !== approval.content_hash) return done(eph('The brief changed after this card was created.'));
          put('approvals', decideApproval(approval, 'approved', p.action, uid, now), approval);
          put('solution_hypotheses', { ...h, status: 'brief_approved', updated_at: now }, h);
          return done(update(`:white_check_mark: Brief approved by ${who} (hash \`${h.brief_hash.slice(0, 12)}\`). Next: \`/outreach draft lead_id:${h.lead_id}\`.`));
        }
        case 'approve_outreach':
        case 'reject_outreach': {
          const o = outreachRows.find((x) => x.outreach_id === approval.entity_id);
          if (!o || o.delivery_state !== 'draft') return done(eph('Draft is not awaiting approval.'));
          if (p.action === 'reject_outreach') {
            put('approvals', decideApproval(approval, 'rejected', p.action, uid, now), approval);
            put('outreach', { ...o, delivery_state: 'rejected', updated_at: now }, o);
            return done(update(`:x: Outreach draft rejected by ${who}.`));
          }
          if (o.draft_hash !== approval.content_hash) return done(eph('The draft changed after this card was created.'));
          put('approvals', decideApproval(approval, 'approved', p.action, uid, now), approval);
          put('outreach', { ...o, approved_hash: o.draft_hash, delivery_state: 'approved_not_sent', updated_at: now }, o);
          return done(update(`:white_check_mark: Draft approved by ${who} (hash \`${o.draft_hash.slice(0, 12)}\`). **Not sent**: delivery is disabled; a send needs its own, separate approval.`));
        }
        default:
          return done(eph('Unsupported action.'));
      }
    }, { inject: { RESEARCH_PROMPT: prompt('research_campaign.md') } });
    w.add('Has changes?', 'n8n-nodes-base.if', 2, truthy("$json.ops.length || $json.followups.length || $json.discord.length"));
    w.execWf('Apply changes', '71-apply-changes', { wait: false }, { lane: 1 });
    w.add('From OpenClaw?', 'n8n-nodes-base.if', 2, truthy("$('Decide').first().json.source === 'openclaw'"));
    w.add('Respond (OpenClaw)', 'n8n-nodes-base.respondToWebhook', 1.1, { respondWith: 'json', responseBody: "={{ JSON.stringify($('Decide').first().json.response) }}", options: { responseCode: "={{ $('Decide').first().json.http_status }}" } }, { lane: 1 });
    w.code('Result', [], async function () {
      return [{ json: { response: $('Decide').first().json.response } }];
    });
    w.chain('From Discord (50)', 'Discord input', 'Input');
    w.chain('OpenClaw command webhook', 'Webhook input', 'Input');
    w.chain('Input', 'Get settings', 'Get campaigns', 'Get leads', 'Get research approvals', 'Get lead evidence', 'Get hypotheses', 'Get outreach', 'Decide', 'Has changes?');
    w.connect('Has changes?', 'Apply changes', 0);
    w.connect('Has changes?', 'From OpenClaw?', 1);
    w.connect('Apply changes', 'From OpenClaw?');
    w.connect('From OpenClaw?', 'Respond (OpenClaw)', 0);
    w.connect('From OpenClaw?', 'Result', 1);
    out.push(w);
  }

  // ==========================================================================
  // 72 Research start / cancel (Gemini Interactions API via Vertex AI).
  // ==========================================================================
  {
    const w = new Workflow('72-research-start', '72 Research · start or cancel provider interaction');
    w.add('When called', 'n8n-nodes-base.executeWorkflowTrigger', 1.1, { inputSource: 'passthrough' });
    w.dtGet('Get settings', 'settings', [], { executeOnce: true });
    w.dtGet('Get campaigns', 'research_campaigns', [], { executeOnce: true });
    w.dtGet('Get approval', 'approvals', [['approval_id', 'eq', "={{ $('When called').first().json.approval_id || '__none__' }}"]], { executeOnce: true });
    w.code('Guard', ['leads'], async function () {
      const S = Object.fromEntries($('Get settings').all().map((i) => [i.json.setting_key, String(i.json.value ?? '')]));
      const inp = $('When called').first().json;
      const now = new Date().toISOString();
      const campaigns = $('Get campaigns').all().map((i) => i.json).filter((c) => c.campaign_id);
      const c = campaigns.find((x) => x.campaign_id === inp.campaign_id);
      const approval = $('Get approval').all().map((i) => i.json).find((a) => a.approval_id) || null;
      const base = `${String(S.research_api_base || '').replace(/\/$/, '')}/projects/${S.research_gcp_project}/locations/${S.research_location || 'global'}/interactions`;
      const stop = (reason, alert) => [{ json: { go: false, reason, result: { ops: c ? [{ table: 'research_campaigns', row: { ...c, status_reason: reason, updated_at: now } }] : [], audit: { actor: 'system', action: 'research_start_blocked', correlation_id: inp.campaign_id }, discord: alert ? [{ channel: S.discord_channel_ops, message: { content: `:warning: Research \`${inp.campaign_id}\`: ${reason}`, allowed_mentions: { parse: [] } } }] : [] } } }];
      if (!c) return stop('campaign_not_found', true);
      if (inp.action === 'cancel') {
        if (!c.interaction_id) return stop('no_interaction_to_cancel', false);
        return [{ json: { go: true, action: 'cancel', campaign: c, url: `${base}/${c.interaction_id}:cancel`, body: {} } }];
      }
      if (S.system_paused === 'true') return stop('system_paused', false);
      if (c.interaction_id) return stop('already_started', false); // idempotent: never create a second interaction
      if (c.status !== 'approved') return stop(`status_${c.status}`, false);
      if (!approval || approval.status !== 'approved' || approval.entity_id !== c.campaign_id) return stop('approval_missing', true);
      if (approvalContentHash(campaignApprovalContent(c)) !== approval.content_hash) return stop('content_changed_after_approval', true);
      if (String(S.research_gcp_project || '').startsWith('REPLACE')) return stop('research_gcp_project_not_configured', true);
      const running = campaigns.filter((x) => x.status === 'researching').length;
      if (running >= Number(S.research_max_concurrent || 2)) return stop('queued_concurrency_limit', false); // the poller starts it later
      const budget = budgetCheck(campaigns, c.cost_estimate_usd, S.research_monthly_budget_usd, now);
      if (budget.over_budget && approval.requested_action !== 'start_research_owner') return stop('monthly_budget_exceeded_needs_owner_approval', true);
      return [{ json: { go: true, action: 'start', campaign: c, url: base, body: { agent: c.agent_id, input: c.prompt, background: true, store: true } } }];
    });
    w.add('Go?', 'n8n-nodes-base.if', 2, truthy('$json.go'));
    w.add('Action', 'n8n-nodes-base.switch', 3, switchOn('$json.action', ['start', 'cancel']), { lane: 0 });
    // No automatic retries on create: a retried POST could start a second paid interaction.
    w.http('Create interaction', { method: 'POST', url: '={{ $json.url }}', cred: CRED.vertex, jsonBody: '={{ JSON.stringify($json.body) }}', options: { timeout: 120000 } }, { retryOnFail: false, onError: 'continueRegularOutput' });
    w.http('Cancel interaction', { method: 'POST', url: '={{ $json.url }}', cred: CRED.vertex, jsonBody: '={{ JSON.stringify($json.body) }}' }, { lane: 1, onError: 'continueRegularOutput' });
    w.code('After create', ['leads'], async function () {
      const S = Object.fromEntries($('Get settings').all().map((i) => [i.json.setting_key, String(i.json.value ?? '')]));
      const c = $('Guard').first().json.campaign;
      const now = new Date().toISOString();
      const res = $input.first().json;
      const r = parseResearchInteraction(res);
      if (!r.id || r.status === 'failed') {
        const why = String(r.error || (res.error && (res.error.message || res.error)) || 'no interaction id returned').slice(0, 300);
        return [{ json: { ops: [{ table: 'research_campaigns', row: { ...c, status: 'failed', status_reason: why, updated_at: now } }], audit: { actor: 'system', action: 'research_start_failed', correlation_id: c.campaign_id }, discord: [{ channel: S.discord_channel_ops, message: { content: `:x: Research \`${c.campaign_id}\` failed to start: ${why}`, allowed_mentions: { parse: [] } } }] } }];
      }
      return [{ json: {
        ops: [
          { table: 'research_campaigns', row: { ...c, status: 'researching', status_reason: '', interaction_id: r.id, started_at: now, updated_at: now } },
          { table: 'research_interactions', row: { interaction_id: r.id, campaign_id: c.campaign_id, provider: c.provider, status: r.status, attempts: 1, usage_json: '', cost_usd: 0, error: '', started_at: now, completed_at: null, last_polled_at: now } },
        ],
        audit: { actor: 'system', action: 'research_started', correlation_id: c.campaign_id },
        discord: [{ channel: S.discord_channel_leads, message: { content: `:satellite: Research \`${c.campaign_id}\` started (interaction \`${r.id}\`). Results arrive asynchronously.`, allowed_mentions: { parse: [] } } }],
      } }];
    });
    w.code('After cancel', ['leads'], async function () {
      const c = $('Guard').first().json.campaign;
      const now = new Date().toISOString();
      const res = $input.first().json;
      const failed = !!res.error;
      return [{ json: { ops: [{ table: 'research_campaigns', row: { ...c, status: failed ? 'researching' : 'cancelled', status_reason: failed ? `cancel_failed:${String(res.error.message || res.error).slice(0, 200)}` : 'cancelled_by_owner', updated_at: now } }], audit: { actor: 'system', action: 'research_cancel', correlation_id: c.campaign_id } } }];
    }, { lane: 1 });
    w.code('Blocked', [], async function () {
      return [{ json: $input.first().json.result }];
    }, { lane: 2 });
    w.execWf('Apply changes', '71-apply-changes', { wait: true });
    w.chain('When called', 'Get settings', 'Get campaigns', 'Get approval', 'Guard', 'Go?');
    w.connect('Go?', 'Action', 0);
    w.connect('Go?', 'Blocked', 1);
    w.connect('Action', 'Create interaction', 0);
    w.connect('Action', 'Cancel interaction', 1);
    w.chain('Create interaction', 'After create', 'Apply changes');
    w.chain('Cancel interaction', 'After cancel', 'Apply changes');
    w.connect('Blocked', 'Apply changes');
    out.push(w);
  }

  // ==========================================================================
  // 73 Research poller — every 5 min. State lives in Data Tables, so it survives restarts;
  // status transitions make it idempotent (a completed interaction is processed once).
  // ==========================================================================
  {
    const w = new Workflow('73-research-poller', '73 Research · poller');
    w.add('Every 5 minutes', 'n8n-nodes-base.scheduleTrigger', 1.2, { rule: { interval: [{ field: 'minutes', minutesInterval: 5 }] } });
    w.dtGet('Get settings', 'settings', [], { executeOnce: true });
    w.dtGet('Get campaigns', 'research_campaigns', [], { executeOnce: true });
    w.dtGet('Get interactions', 'research_interactions', [], { executeOnce: true });
    w.code('Select', [], async function () {
      const S = Object.fromEntries($('Get settings').all().map((i) => [i.json.setting_key, String(i.json.value ?? '')]));
      if (S.system_paused === 'true') return [];
      const cs = $('Get campaigns').all().map((i) => i.json).filter((c) => c.campaign_id);
      const its = Object.fromEntries($('Get interactions').all().map((i) => [i.json.interaction_id, i.json]));
      const base = `${String(S.research_api_base || '').replace(/\/$/, '')}/projects/${S.research_gcp_project}/locations/${S.research_location || 'global'}/interactions`;
      const out = cs.filter((c) => c.status === 'researching' && c.interaction_id)
        .map((c) => ({ json: { kind: 'poll', campaign: c, interaction: its[c.interaction_id] || null, url: `${base}/${c.interaction_id}` } }));
      // Queued (approved but over the concurrency limit) campaigns: ask 72 to start them now.
      const running = out.length;
      const free = Math.max(0, Number(S.research_max_concurrent || 2) - running);
      const queued = cs.filter((c) => c.status === 'approved' && !c.interaction_id).slice(0, free);
      return out.concat(queued.map((c) => ({ json: { kind: 'start', campaign: c } })));
    });
    w.add('Loop', 'n8n-nodes-base.splitInBatches', 3, { batchSize: 1, options: {} });
    w.add('Kind', 'n8n-nodes-base.switch', 3, switchOn('$json.kind', ['poll', 'start']), { lane: 1 });
    w.http('Get interaction', { method: 'GET', url: '={{ $json.url }}', cred: CRED.vertex }, { lane: 1, onError: 'continueRegularOutput' });
    w.code('Evaluate poll', ['leads'], async function () {
      const S = Object.fromEntries($('Get settings').all().map((i) => [i.json.setting_key, String(i.json.value ?? '')]));
      const item = $('Loop').first().json;
      const c = item.campaign;
      const prev = item.interaction || { interaction_id: c.interaction_id, campaign_id: c.campaign_id, provider: c.provider, attempts: 0, started_at: c.started_at };
      const now = new Date().toISOString();
      const res = $input.first().json;
      const r = res.error && !res.status ? { status: 'poll_error', error: String(res.error.message || res.error) } : parseResearchInteraction(res);
      const ops = [];
      const discord = [];
      const followups = [];
      const files = [];
      const it = { ...prev, status: r.status, attempts: Number(prev.attempts || 0) + 1, last_polled_at: now, usage_json: r.usage ? JSON.stringify(r.usage).slice(0, 2000) : String(prev.usage_json || ''), error: String(r.error || '').slice(0, 300) };
      const ageH = (Date.now() - Date.parse(c.started_at || now)) / 3600000;
      if (r.status === 'completed') {
        const dir = `/data/artifacts/research/${c.campaign_id}`;
        const cites = (r.citations || []).map((x, i) => `${i + 1}. [${x.title || x.url}](${x.url})`).join('\n');
        const body = `# Research report — ${c.name}\n\nCampaign: ${c.campaign_id} · provider: ${c.provider} (${c.agent_id}) · retrieved ${now}\n\n${r.text || '_(empty report)_'}\n\n## Citations (provider metadata)\n${cites || '_none returned_'}\n`;
        files.push({ path: `${dir}/report.md`, content: body, mime: 'text/markdown' });
        files.push({ path: `${dir}/citations.json`, content: JSON.stringify(r.citations || [], null, 2), mime: 'application/json' });
        const usable = !!r.text && (r.citations || []).length > 0;
        const retention = new Date(Date.now() + Number(S.lead_retention_days || 180) * 86400000).toISOString();
        ops.push({ table: 'research_reports', row: { report_id: `R-${c.campaign_id}`, campaign_id: c.campaign_id, provider: c.provider, version: 1, report_path: `${dir}/report.md`, citations_path: `${dir}/citations.json`, executive_summary: String(r.text || '').slice(0, 1500), citation_count: (r.citations || []).length, usable, unusable_reason: usable ? '' : (r.text ? 'no citations returned' : 'empty report'), retention_until: retention, created_at: now } });
        ops.push({ table: 'research_interactions', row: { ...it, completed_at: now, cost_usd: Number(c.cost_estimate_usd || 0) } });
        ops.push({ table: 'research_campaigns', row: { ...c, status: usable ? 'extracting' : 'unusable', status_reason: usable ? '' : 'report has no citations', cost_actual_usd: Number(c.cost_estimate_usd || 0), completed_at: now, updated_at: now } });
        if (usable) followups.push({ workflow: '74-lead-extraction', input: { campaign_id: c.campaign_id } });
        discord.push({ channel: S.discord_channel_leads, message: { content: usable ? `:page_facing_up: Research \`${c.campaign_id}\` completed: ${(r.citations || []).length} citations. Extracting leads…` : `:warning: Research \`${c.campaign_id}\` completed but is unusable (${r.text ? 'no citations' : 'empty report'}).`, allowed_mentions: { parse: [] } } });
      } else if (r.status === 'failed' || r.status === 'cancelled') {
        ops.push({ table: 'research_interactions', row: { ...it, completed_at: now } });
        ops.push({ table: 'research_campaigns', row: { ...c, status: r.status, status_reason: String(r.error || r.raw_status || '').slice(0, 300), updated_at: now } });
        discord.push({ channel: S.discord_channel_ops, message: { content: `:x: Research \`${c.campaign_id}\` ${r.status}: ${String(r.error || '').slice(0, 300)}`, allowed_mentions: { parse: [] } } });
      } else if (ageH > Number(S.research_timeout_hours || 6)) {
        ops.push({ table: 'research_interactions', row: it });
        ops.push({ table: 'research_campaigns', row: { ...c, status: 'timed_out', status_reason: `no result after ${Math.round(ageH)} h`, updated_at: now } });
        discord.push({ channel: S.discord_channel_ops, message: { content: `:alarm_clock: Research \`${c.campaign_id}\` timed out after ${Math.round(ageH)} h. Use /research-cancel if it is still running at the provider.`, allowed_mentions: { parse: [] } } });
      } else {
        ops.push({ table: 'research_interactions', row: it });
      }
      return [{ json: { files, result: { ops, discord, followups, audit: { actor: 'system', action: `research_poll:${r.status}`, correlation_id: c.campaign_id } } } }];
    }, { lane: 1 });
    w.code('Report files', [], async function () {
      const out = [];
      for (const f of $input.first().json.files || []) {
        out.push({ json: { path: f.path }, binary: { data: await this.helpers.prepareBinaryData(Buffer.from(f.content, 'utf8'), f.path.split('/').pop(), f.mime) } });
      }
      return out.length ? out : [{ json: { path: '' } }];
    }, { lane: 1 });
    w.add('Has file?', 'n8n-nodes-base.if', 2, truthy('$json.path'), { lane: 1 });
    w.add('Write report files', 'n8n-nodes-base.readWriteFile', 1, { operation: 'write', fileName: '={{ $json.path }}', dataPropertyName: 'data', options: {} }, { lane: 1 });
    w.code('Changes', [], async function () {
      return [{ json: $('Evaluate poll').first().json.result }];
    }, { lane: 1, executeOnce: true });
    w.execWf('Apply changes', '71-apply-changes', { wait: true }, { lane: 1 });
    w.code('Start input', [], async function () {
      const c = $input.first().json.campaign;
      return [{ json: { action: 'start', campaign_id: c.campaign_id, approval_id: '' } }];
    }, { lane: 2 });
    w.dtGet('Find approval', 'approvals', [['entity_id', 'eq', '={{ $json.campaign_id }}'], ['status', 'eq', 'approved']], { lane: 2 });
    w.code('Start with approval', [], async function () {
      const a = $input.all().map((i) => i.json).find((x) => x.approval_id && x.entity_type === 'campaign');
      return [{ json: { action: 'start', campaign_id: $('Start input').first().json.campaign_id, approval_id: a ? a.approval_id : '' } }];
    }, { lane: 2 });
    w.execWf('Start queued', '72-research-start', { wait: true }, { lane: 2 });
    w.chain('Every 5 minutes', 'Get settings', 'Get campaigns', 'Get interactions', 'Select', 'Loop');
    w.connect('Loop', 'Kind', 1);
    w.connect('Kind', 'Get interaction', 0);
    w.connect('Kind', 'Start input', 1);
    w.chain('Get interaction', 'Evaluate poll', 'Report files', 'Has file?');
    w.connect('Has file?', 'Write report files', 0);
    w.connect('Has file?', 'Changes', 1);
    w.connect('Write report files', 'Changes');
    w.chain('Changes', 'Apply changes', 'Loop');
    w.chain('Start input', 'Find approval', 'Start with approval', 'Start queued', 'Loop');
    out.push(w);
  }

  // ==========================================================================
  // 74 Lead extraction → validation → scoring → Discord digest (on-prem OpenClaw).
  // ==========================================================================
  {
    const w = new Workflow('74-lead-extraction', '74 Research · extract, validate & score leads');
    w.add('When called', 'n8n-nodes-base.executeWorkflowTrigger', 1.1, { inputSource: 'passthrough' });
    w.dtGet('Get settings', 'settings', [], { executeOnce: true });
    w.dtGet('Get campaign', 'research_campaigns', [['campaign_id', 'eq', "={{ $('When called').first().json.campaign_id }}"]], { executeOnce: true });
    w.dtGet('Get report', 'research_reports', [['campaign_id', 'eq', "={{ $('When called').first().json.campaign_id }}"]], { executeOnce: true });
    w.dtGet('Get leads', 'leads', [], { executeOnce: true });
    w.add('Read report', 'n8n-nodes-base.readWriteFile', 1, { operation: 'read', fileSelector: "={{ $('Get report').first().json.report_path || '/nonexistent' }}", options: {} }, { executeOnce: true, alwaysOutputData: true, onError: 'continueRegularOutput' });
    w.add('Report text', 'n8n-nodes-base.extractFromFile', 1, { operation: 'text', options: {} }, { alwaysOutputData: true, onError: 'continueRegularOutput' });
    w.code('Extract request', ['openclaw-chat'], async function () {
      const c = $('Get campaign').first().json;
      const text = String(($input.first() && $input.first().json.data) || '');
      if (!c.campaign_id || c.status !== 'extracting' || !text) return [{ json: { skip: true, reason: !c.campaign_id ? 'campaign_not_found' : c.status !== 'extracting' ? `status_${c.status}` : 'report_missing' } }];
      const input = { campaign: { objective: c.objective, industries: c.industries, geographies: c.geographies, icp: c.icp }, report: text.slice(0, 40000) };
      return [{ json: { skip: false, request: buildChatRequest({ prompt: __PROMPT__, schema: __SCHEMA__, input, maxTokens: 6000 }) } }];
    }, { inject: { PROMPT: prompt('extract_leads.md'), SCHEMA: schema('lead-extraction.schema.json') } });
    w.add('Proceed?', 'n8n-nodes-base.if', 2, truthy('!$json.skip'));
    w.http('OpenClaw extract leads', { ...OC_CHAT('={{ JSON.stringify($json.request) }}'), options: { timeout: 900000 } }, { onError: 'continueRegularOutput', retryOnFail: false });
    w.code('Validate candidates', ['openclaw-chat', 'schema-validate', 'leads'], async function () {
      const S = Object.fromEntries($('Get settings').all().map((i) => [i.json.setting_key, String(i.json.value ?? '')]));
      const c = $('Get campaign').first().json;
      const now = new Date().toISOString();
      const parsed = parseChatResponse($input.first().json);
      const res = parsed.value || {};
      const errors = parsed.error ? [parsed.error] : validateSchema(__SCHEMA__, res);
      const report = $('Get report').first().json;
      const existing = Object.fromEntries($('Get leads').all().map((i) => [i.json.lead_id, i.json]));
      const retention = new Date(Date.now() + Number(S.lead_retention_days || 180) * 86400000).toISOString();
      if (errors.length || !res.usable) {
        const why = errors.length ? `extraction invalid: ${errors.slice(0, 3).join('; ')}` : `report unusable: ${res.unusable_reason || 'no organizations'}`;
        return [{ json: { kind: 'final', result: {
          ops: [
            { table: 'research_campaigns', row: { ...c, status: errors.length ? 'extraction_failed' : 'unusable', status_reason: why.slice(0, 300), updated_at: now } },
            { table: 'research_reports', row: { ...report, usable: false, unusable_reason: why.slice(0, 300) } },
          ],
          discord: [{ channel: S.discord_channel_ops, message: { content: `:warning: Campaign \`${c.campaign_id}\`: ${why}`.slice(0, 1900), allowed_mentions: { parse: [] } } }],
          audit: { actor: 'system', action: 'lead_extraction_failed', correlation_id: c.campaign_id },
        } } }];
      }
      const out = [];
      const quarantined = [];
      for (const cand of res.candidates || []) {
        const ok = orgKey(cand.organization, cand.website);
        const lead_id = leadIdFor(ok);
        const ev = checkEvidence(cand);
        const evidence_rows = (cand.evidence || []).map((e) => ({
          evidence_id: evidenceIdFor(lead_id, e.url, e.claim), lead_id, claim: e.claim, url: e.url, source_title: e.source_title || '', publisher: e.publisher || '',
          published_at: e.published_at || '', retrieved_at: now, excerpt: e.excerpt || '', source_type: e.source_type,
          verification_state: e.is_inference ? 'inference' : /^https:\/\//.test(e.url) ? 'cited' : 'rejected_url',
        }));
        const org = { org_key: ok, canonical_name: cand.organization, website: cand.website || '', domain: cand.website ? domainOf(cand.website) : '', industry: cand.industry || '', locations: (cand.locations || []).join('; '), dedupe_keys: normalizeOrgName(cand.organization), created_at: (existing[lead_id] && existing[lead_id].created_at) || now, updated_at: now };
        const prev = existing[lead_id] || null;
        const leadBase = {
          lead_id, org_key: ok, organization: cand.organization, campaign_id: c.campaign_id, problem: cand.problem, intent_signal: cand.intent_signal || '', signals: (cand.signals || []).join(','),
          score_evidence: 0, score_pain: 0, score_fit: 0, score_intent: 0, score_reach: 0, score_total: 0, band: 'quarantined', score_reasons: '',
          evidence_ok: ev.ok, evidence_reason: ev.reason, status: 'quarantined', owner: '', rejection_reason: '', contact_route: cand.contact_route || '',
          retention_until: retention, created_at: (prev && prev.created_at) || now, updated_at: now,
        };
        if (!ev.ok) {
          quarantined.push({ org, lead: prev && !['quarantined'].includes(prev.status) ? { ...prev, updated_at: now } : leadBase, evidence_rows });
          continue;
        }
        out.push({ json: { kind: 'score', lead: leadBase, prev, org, evidence_rows } });
      }
      const ops = [];
      for (const q of quarantined) {
        ops.push({ table: 'organizations', row: q.org });
        ops.push({ table: 'leads', row: q.lead });
        for (const e of q.evidence_rows) ops.push({ table: 'lead_evidence', row: e });
      }
      return [{ json: { kind: 'quarantine', result: { ops, audit: { actor: 'system', action: 'lead_quarantine', correlation_id: c.campaign_id } }, quarantined: quarantined.length, summary: res.report_summary } }, ...out];
    }, { inject: { SCHEMA: schema('lead-extraction.schema.json') } });
    w.add('Kind', 'n8n-nodes-base.switch', 3, switchOn('$json.kind', ['final', 'quarantine', 'score']));
    w.code('Final changes', [], async function () {
      return [{ json: $input.first().json.result }];
    }, { lane: 1 });
    w.execWf('Apply failure', '71-apply-changes', { wait: true }, { lane: 1 });
    w.code('Quarantine changes', [], async function () {
      return [{ json: $input.first().json.result }];
    }, { lane: 2 });
    w.execWf('Apply quarantine', '71-apply-changes', { wait: true }, { lane: 2 });
    w.add('Anything to score?', 'n8n-nodes-base.if', 2, truthy("$('Validate candidates').all().some((i) => i.json.kind === 'score')"), { lane: 2 });
    w.add('Loop over leads', 'n8n-nodes-base.splitInBatches', 3, { batchSize: 1, options: {} }, { lane: 3 });
    w.code('Score request', ['openclaw-chat'], async function () {
      const j = $input.first().json;
      const evidence = j.evidence_rows.map((e) => ({ evidence_id: e.evidence_id, claim: e.claim, url: e.url, source_type: e.source_type, published_at: e.published_at, excerpt: e.excerpt, inference: e.verification_state === 'inference' }));
      return [{ json: { ...j, request: buildChatRequest({ prompt: __PROMPT__, schema: __SCHEMA__, profile: __PROFILE__, input: { lead: { organization: j.lead.organization, problem: j.lead.problem, intent_signal: j.lead.intent_signal, signals: j.lead.signals }, evidence } }) } }];
    }, { lane: 3, inject: { PROMPT: prompt('score_lead.md'), SCHEMA: schema('lead-score.schema.json'), PROFILE } });
    w.http('OpenClaw score lead', { ...OC_CHAT('={{ JSON.stringify($json.request) }}'), options: { timeout: 600000 } }, { lane: 3, onError: 'continueRegularOutput', retryOnFail: false });
    w.code('Score result', ['openclaw-chat', 'schema-validate', 'leads', 'discord-verify'], async function () {
      const S = Object.fromEntries($('Get settings').all().map((i) => [i.json.setting_key, String(i.json.value ?? '')]));
      const j = $('Score request').first().json;
      const now = new Date().toISOString();
      const parsed = parseChatResponse($input.first().json);
      const res = parsed.value || {};
      const errors = parsed.error ? [parsed.error] : validateSchema(__SCHEMA__, res);
      const ops = [{ table: 'organizations', row: j.org }];
      const discord = [];
      for (const e of j.evidence_rows) ops.push({ table: 'lead_evidence', row: e });
      // Decisions already taken on this organization are never reset by new research.
      const decided = j.prev && ['approved', 'rejected', 'brief_building', 'in_review'].includes(j.prev.status);
      if (errors.length) {
        const lead = decided ? { ...j.prev, updated_at: now } : { ...j.lead, status: 'score_failed', band: 'quarantined', evidence_reason: `scoring failed: ${errors.slice(0, 2).join('; ')}`.slice(0, 300) };
        ops.push({ table: 'leads', row: lead });
        return [{ json: { band: 'score_failed', result: { ops, audit: { actor: 'system', action: 'lead_score_failed', correlation_id: j.lead.campaign_id } } } }];
      }
      const comp = res.components;
      const total = weightedScore(comp);
      const band = leadBand(total, true);
      const status = decided ? j.prev.status : band === 'high_priority' || band === 'review' ? 'in_review' : band;
      const lead = { ...(j.prev || {}), ...j.lead, score_evidence: comp.evidence_quality, score_pain: comp.business_pain, score_fit: comp.appwithai_fit, score_intent: comp.commercial_intent, score_reach: comp.reachability, score_total: total, band, score_reasons: res.reasons.join(' · ').slice(0, 1500), status, created_at: (j.prev && j.prev.created_at) || j.lead.created_at, rejection_reason: (j.prev && j.prev.rejection_reason) || '' };
      ops.push({ table: 'leads', row: lead });
      const crypto = require('crypto');
      const hypId = 'H-' + crypto.createHash('sha256').update(`${lead.lead_id}|${j.lead.campaign_id}`).digest('hex').slice(0, 16);
      const h = res.hypothesis;
      ops.push({ table: 'solution_hypotheses', row: {
        hypothesis_id: hypId, lead_id: lead.lead_id, version: 1, fit_explanation: h.fit_explanation, application_boundary: h.application_boundary || '', modules: h.modules.join(','),
        entities: h.entities.join(', '), workflows: h.workflows.join(' | '), reports: h.reports.join(' | '), risks: h.risks.join(' | '), assumptions: h.assumptions.join(' | '),
        brief_path: '', brief_hash: '', status: 'provisional', created_at: now, updated_at: now,
      } });
      if (status === 'in_review' && !decided) {
        const fixedId = 'A-' + crypto.createHash('sha256').update(`${lead.lead_id}|${j.lead.campaign_id}|review`).digest('hex').slice(0, 30);
        const ap = newApproval('lead', lead.lead_id, 'review_lead', approvalContentHash({ lead_id: lead.lead_id, score_total: total, problem: lead.problem, evidence: j.evidence_rows.map((e) => e.evidence_id).sort() }), S.approval_ttl_hours, S.discord_channel_leads, now, fixedId);
        ops.push({ table: 'approvals', row: ap });
        discord.push({ channel: S.discord_channel_leads, message: buildLeadCard({ ...lead, fit: h.fit_explanation }, j.evidence_rows, ap, buildCustomId) });
      }
      return [{ json: { band, result: { ops, discord, audit: { actor: 'system', action: 'lead_scored', correlation_id: j.lead.campaign_id } } } }];
    }, { lane: 3, inject: { SCHEMA: schema('lead-score.schema.json') } });
    w.code('Lead changes', [], async function () {
      return [{ json: $input.first().json.result }];
    }, { lane: 3 });
    w.execWf('Apply lead', '71-apply-changes', { wait: true }, { lane: 3 });
    w.code('Digest', [], async function () {
      const S = Object.fromEntries($('Get settings').all().map((i) => [i.json.setting_key, String(i.json.value ?? '')]));
      const c = $('Get campaign').first().json;
      const now = new Date().toISOString();
      const q = $('Validate candidates').all().map((i) => i.json).find((x) => x.kind === 'quarantine') || {};
      const bands = {};
      let scored = [];
      try { scored = $('Score result').all(); } catch (e) { scored = []; } // nothing reached scoring
      for (const i of scored) bands[i.json.band] = (bands[i.json.band] || 0) + 1;
      const parts = Object.entries(bands).map(([k, v]) => `${k}: ${v}`).join(' · ');
      return [{ json: {
        ops: [{ table: 'research_campaigns', row: { ...c, status: 'completed', status_reason: '', updated_at: now } }],
        discord: [{ channel: S.discord_channel_leads, message: { content: `:bar_chart: **Campaign \`${c.campaign_id}\` done** — ${parts || 'no scored leads'} · quarantined (insufficient evidence): ${q.quarantined || 0}\n${String(q.summary || '').slice(0, 900)}\nUse \`/leads campaign_id:${c.campaign_id}\` to list them.`, allowed_mentions: { parse: [] } } }],
        audit: { actor: 'system', action: 'campaign_completed', correlation_id: c.campaign_id },
      } }];
    }, { lane: 4, executeOnce: true });
    w.execWf('Apply digest', '71-apply-changes', { wait: true }, { lane: 4 });
    w.chain('When called', 'Get settings', 'Get campaign', 'Get report', 'Get leads', 'Read report', 'Report text', 'Extract request', 'Proceed?');
    w.connect('Proceed?', 'OpenClaw extract leads', 0);
    w.chain('OpenClaw extract leads', 'Validate candidates', 'Kind');
    w.connect('Kind', 'Final changes', 0);
    w.connect('Kind', 'Quarantine changes', 1);
    w.connect('Kind', 'Loop over leads', 2);
    w.chain('Final changes', 'Apply failure');
    w.chain('Quarantine changes', 'Apply quarantine', 'Anything to score?');
    w.connect('Anything to score?', 'Digest', 1);
    w.connect('Loop over leads', 'Digest', 0);
    w.connect('Loop over leads', 'Score request', 1);
    w.chain('Score request', 'OpenClaw score lead', 'Score result', 'Lead changes', 'Apply lead', 'Loop over leads');
    w.chain('Digest', 'Apply digest');
    out.push(w);
  }

  // ==========================================================================
  // 75 AppWithAI brief builder (approved lead → detailed model-building brief).
  // ==========================================================================
  {
    const w = new Workflow('75-appwithai-brief', '75 Research · AppWithAI brief builder');
    w.add('When called', 'n8n-nodes-base.executeWorkflowTrigger', 1.1, { inputSource: 'passthrough' });
    w.dtGet('Get settings', 'settings', [], { executeOnce: true });
    w.dtGet('Get lead', 'leads', [['lead_id', 'eq', "={{ $('When called').first().json.lead_id }}"]], { executeOnce: true });
    w.dtGet('Get evidence', 'lead_evidence', [['lead_id', 'eq', "={{ $('When called').first().json.lead_id }}"]], { executeOnce: true });
    w.dtGet('Get hypotheses', 'solution_hypotheses', [['lead_id', 'eq', "={{ $('When called').first().json.lead_id }}"]], { executeOnce: true });
    w.code('Brief request', ['openclaw-chat'], async function () {
      const S = Object.fromEntries($('Get settings').all().map((i) => [i.json.setting_key, String(i.json.value ?? '')]));
      const lead = $('Get lead').first().json;
      const h = $('Get hypotheses').all().map((i) => i.json).filter((x) => x.hypothesis_id).sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at)))[0];
      const evidence = $('Get evidence').all().map((i) => i.json).filter((e) => e.evidence_id && e.verification_state === 'cited');
      if (S.system_paused === 'true' || !lead.lead_id || !['approved', 'brief_building'].includes(lead.status) || !h) return [{ json: { skip: true } }];
      const input = { lead: { organization: lead.organization, problem: lead.problem, intent_signal: lead.intent_signal }, evidence: evidence.map((e) => ({ evidence_id: e.evidence_id, claim: e.claim, url: e.url })), hypothesis: h };
      return [{ json: { skip: false, hypothesis: h, request: buildChatRequest({ prompt: __PROMPT__, schema: __SCHEMA__, profile: __PROFILE__, input, maxTokens: 6000 }) } }];
    }, { inject: { PROMPT: prompt('build_brief.md'), SCHEMA: schema('appwithai-brief.schema.json'), PROFILE } });
    w.add('Proceed?', 'n8n-nodes-base.if', 2, truthy('!$json.skip'));
    w.http('OpenClaw build brief', { ...OC_CHAT('={{ JSON.stringify($json.request) }}'), options: { timeout: 900000 } }, { onError: 'continueRegularOutput', retryOnFail: false });
    w.code('Render brief', ['openclaw-chat', 'schema-validate', 'leads', 'discord-verify'], async function () {
      const S = Object.fromEntries($('Get settings').all().map((i) => [i.json.setting_key, String(i.json.value ?? '')]));
      const lead = $('Get lead').first().json;
      const h = $('Brief request').first().json.hypothesis;
      const now = new Date().toISOString();
      const parsed = parseChatResponse($input.first().json);
      const b = parsed.value || {};
      const errors = parsed.error ? [parsed.error] : validateSchema(__SCHEMA__, b);
      if (errors.length) {
        return [{ json: { files: [], result: { ops: [{ table: 'leads', row: { ...lead, status: 'approved', updated_at: now } }], discord: [{ channel: S.discord_channel_ops, message: { content: `:robot: Brief for \`${lead.lead_id}\` invalid: ${errors.slice(0, 3).join('; ')}`.slice(0, 1900), allowed_mentions: { parse: [] } } }], audit: { actor: 'system', action: 'brief_failed', correlation_id: lead.lead_id } } } }];
      }
      const list = (a) => (a && a.length ? a.map((x) => `- ${x}`).join('\n') : '_None_');
      const md = [
        `# AppWithAI brief — ${lead.organization}`, `Lead \`${lead.lead_id}\` · score ${lead.score_total}/100 (${lead.band}) · generated ${now}`,
        `## Summary\n${b.summary}`, `## Why AppWithAI\n${h.fit_explanation}`,
        `## Entities & relationships\n${b.entities.map((e) => `- **${e.name}**: ${e.fields.join(', ')}${e.relationships && e.relationships.length ? ` — ${e.relationships.join('; ')}` : ''}`).join('\n')}`,
        `## Roles\n${b.roles.map((r) => `- **${r.name}**: ${r.permissions.join(', ')}`).join('\n')}`,
        `## Forms\n${b.forms.map((f) => `- **${f.name}**: ${f.sections.join(', ')}`).join('\n') || '_None_'}`,
        `## Rules\n${list(b.rules)}`,
        `## Workflows\n${b.workflows.map((x) => `- **${x.name}**: ${x.steps.join(' → ')}${x.approvals && x.approvals.length ? ` (approvals: ${x.approvals.join(', ')})` : ''}`).join('\n')}`,
        `## Reports & dashboards\n${list(b.reports)}`, `## Integrations\n${list(b.integrations)}`, `## Assumptions\n${list(b.assumptions)}`,
        `## Modeling prompt\n\n\`\`\`text\n${b.modeling_prompt}\n\`\`\``,
      ].join('\n\n');
      const version = Number(h.version || 1);
      const path = `/data/artifacts/leads/${lead.lead_id}/brief-v${version}.md`;
      const brief_hash = approvalContentHash(md);
      const ap = newApproval('hypothesis', h.hypothesis_id, 'approve_brief', brief_hash, S.approval_ttl_hours, S.discord_channel_leads, now);
      const card = {
        content: `:blue_book: **AppWithAI brief** for **${lead.organization}** (\`${lead.lead_id}\`) — owner approval needed.\nFile: \`${path}\` · hash \`${brief_hash.slice(0, 12)}\``,
        embeds: [{ title: 'Summary', description: b.summary.slice(0, 1500), fields: [{ name: 'Entities', value: b.entities.map((e) => e.name).join(', ').slice(0, 1000) || '—' }, { name: 'Workflows', value: b.workflows.map((x) => x.name).join(', ').slice(0, 1000) || '—' }] }],
        components: [{ type: 1, components: [{ type: 2, style: 3, label: 'Approve brief', custom_id: buildCustomId('approve_brief', ap.approval_id, ap.nonce) }, { type: 2, style: 4, label: 'Reject', custom_id: buildCustomId('reject_brief', ap.approval_id, ap.nonce) }] }],
        allowed_mentions: { parse: [] },
      };
      return [{ json: { files: [{ path, content: md }], result: {
        ops: [
          { table: 'solution_hypotheses', row: { ...h, brief_path: path, brief_hash, status: 'brief_ready', updated_at: now } },
          { table: 'leads', row: { ...lead, status: 'approved', updated_at: now } },
          { table: 'approvals', row: ap },
        ],
        discord: [{ channel: S.discord_channel_leads, message: card }],
        audit: { actor: 'system', action: 'brief_built', correlation_id: lead.lead_id },
      } } }];
    }, { inject: { SCHEMA: schema('appwithai-brief.schema.json') } });
    w.code('Brief file', [], async function () {
      const f = ($input.first().json.files || [])[0];
      if (!f) return [{ json: { path: '' } }];
      return [{ json: { path: f.path }, binary: { data: await this.helpers.prepareBinaryData(Buffer.from(f.content, 'utf8'), f.path.split('/').pop(), 'text/markdown') } }];
    });
    w.add('Has file?', 'n8n-nodes-base.if', 2, truthy('$json.path'));
    w.add('Write brief', 'n8n-nodes-base.readWriteFile', 1, { operation: 'write', fileName: '={{ $json.path }}', dataPropertyName: 'data', options: {} });
    w.code('Changes', [], async function () {
      return [{ json: $('Render brief').first().json.result }];
    }, { executeOnce: true });
    w.execWf('Apply changes', '71-apply-changes', { wait: true });
    w.chain('When called', 'Get settings', 'Get lead', 'Get evidence', 'Get hypotheses', 'Brief request', 'Proceed?');
    w.connect('Proceed?', 'OpenClaw build brief', 0);
    w.chain('OpenClaw build brief', 'Render brief', 'Brief file', 'Has file?');
    w.connect('Has file?', 'Write brief', 0);
    w.connect('Has file?', 'Changes', 1);
    w.chain('Write brief', 'Changes', 'Apply changes');
    out.push(w);
  }

  // ==========================================================================
  // 76 Outreach draft (approved brief → draft with factual-claim checks). Never sends.
  // ==========================================================================
  {
    const w = new Workflow('76-outreach-draft', '76 Research · outreach draft (no send)');
    w.add('When called', 'n8n-nodes-base.executeWorkflowTrigger', 1.1, { inputSource: 'passthrough' });
    w.dtGet('Get settings', 'settings', [], { executeOnce: true });
    w.dtGet('Get lead', 'leads', [['lead_id', 'eq', "={{ $('When called').first().json.lead_id }}"]], { executeOnce: true });
    w.dtGet('Get evidence', 'lead_evidence', [['lead_id', 'eq', "={{ $('When called').first().json.lead_id }}"]], { executeOnce: true });
    w.dtGet('Get hypothesis', 'solution_hypotheses', [['hypothesis_id', 'eq', "={{ $('When called').first().json.hypothesis_id }}"]], { executeOnce: true });
    w.code('Draft request', ['openclaw-chat'], async function () {
      const S = Object.fromEntries($('Get settings').all().map((i) => [i.json.setting_key, String(i.json.value ?? '')]));
      const lead = $('Get lead').first().json;
      const h = $('Get hypothesis').first().json;
      const evidence = $('Get evidence').all().map((i) => i.json).filter((e) => e.evidence_id && e.verification_state === 'cited');
      if (S.system_paused === 'true' || !lead.lead_id || h.status !== 'brief_approved' || !evidence.length) return [{ json: { skip: true } }];
      const input = { lead: { organization: lead.organization, problem: lead.problem }, evidence: evidence.map((e) => ({ evidence_id: e.evidence_id, claim: e.claim, url: e.url })), brief_summary: h.fit_explanation, appwithai_url: S.appwithai_url };
      return [{ json: { skip: false, request: buildChatRequest({ prompt: __PROMPT__, schema: __SCHEMA__, profile: __PROFILE__, input }) } }];
    }, { inject: { PROMPT: prompt('draft_outreach.md'), SCHEMA: schema('outreach-draft.schema.json'), PROFILE } });
    w.add('Proceed?', 'n8n-nodes-base.if', 2, truthy('!$json.skip'));
    w.http('OpenClaw draft outreach', { ...OC_CHAT('={{ JSON.stringify($json.request) }}'), options: { timeout: 600000 } }, { onError: 'continueRegularOutput', retryOnFail: false });
    w.code('Check claims', ['openclaw-chat', 'schema-validate', 'leads', 'discord-verify'], async function () {
      const S = Object.fromEntries($('Get settings').all().map((i) => [i.json.setting_key, String(i.json.value ?? '')]));
      const lead = $('Get lead').first().json;
      const h = $('Get hypothesis').first().json;
      const evidenceIds = $('Get evidence').all().map((i) => i.json).filter((e) => e.evidence_id && e.verification_state === 'cited').map((e) => e.evidence_id);
      const now = new Date().toISOString();
      const parsed = parseChatResponse($input.first().json);
      const d = parsed.value || {};
      const errors = parsed.error ? [parsed.error] : validateSchema(__SCHEMA__, d);
      const problems = errors.length ? errors : checkOutreachClaims(d, evidenceIds, S.appwithai_url);
      const md = errors.length ? '' : `Subject: ${d.subject}\n\n${d.body}\n\n---\nClaims:\n${d.claims.map((c) => `- ${c.text} [${c.evidence_id}]`).join('\n')}\n`;
      const draft_hash = md ? approvalContentHash(md) : '';
      const crypto = require('crypto');
      const outreach_id = 'OR-' + crypto.createHash('sha256').update(`${lead.lead_id}|${h.hypothesis_id}|${draft_hash}`).digest('hex').slice(0, 16);
      const path = `/data/artifacts/leads/${lead.lead_id}/outreach-${outreach_id}.md`;
      const row = { outreach_id, lead_id: lead.lead_id, hypothesis_id: h.hypothesis_id, channel: 'manual', draft_path: md ? path : '', draft_hash, approved_hash: '', claim_check: problems.length ? problems.join(' | ').slice(0, 1500) : 'passed', delivery_state: problems.length ? 'draft_failed_checks' : 'draft', platform_ref: '', response: '', created_at: now, updated_at: now };
      const ops = [{ table: 'outreach', row }];
      const discord = [];
      if (!problems.length) {
        const ap = newApproval('outreach', outreach_id, 'approve_outreach', draft_hash, S.approval_ttl_hours, S.discord_channel_leads, now);
        ops.push({ table: 'approvals', row: ap });
        discord.push({ channel: S.discord_channel_leads, message: {
          content: `:envelope: **Outreach draft** for **${lead.organization}** — claim check passed. Approval records the exact text (hash \`${draft_hash.slice(0, 12)}\`). **Sending is disabled.**\n>>> ${md.slice(0, 1500)}`,
          components: [{ type: 1, components: [{ type: 2, style: 3, label: 'Approve draft', custom_id: buildCustomId('approve_outreach', ap.approval_id, ap.nonce) }, { type: 2, style: 4, label: 'Reject', custom_id: buildCustomId('reject_outreach', ap.approval_id, ap.nonce) }] }],
          allowed_mentions: { parse: [] },
        } });
      } else {
        discord.push({ channel: S.discord_channel_leads, message: { content: `:warning: Outreach draft for **${lead.organization}** failed the factual-claim check and was not offered for approval:\n${problems.slice(0, 5).map((p) => `- ${p}`).join('\n')}`.slice(0, 1900), allowed_mentions: { parse: [] } } });
      }
      return [{ json: { files: md ? [{ path, content: md }] : [], result: { ops, discord, audit: { actor: 'system', action: 'outreach_drafted', correlation_id: lead.lead_id } } } }];
    }, { inject: { SCHEMA: schema('outreach-draft.schema.json') } });
    w.code('Draft file', [], async function () {
      const f = ($input.first().json.files || [])[0];
      if (!f) return [{ json: { path: '' } }];
      return [{ json: { path: f.path }, binary: { data: await this.helpers.prepareBinaryData(Buffer.from(f.content, 'utf8'), f.path.split('/').pop(), 'text/markdown') } }];
    });
    w.add('Has file?', 'n8n-nodes-base.if', 2, truthy('$json.path'));
    w.add('Write draft', 'n8n-nodes-base.readWriteFile', 1, { operation: 'write', fileName: '={{ $json.path }}', dataPropertyName: 'data', options: {} });
    w.code('Changes', [], async function () {
      return [{ json: $('Check claims').first().json.result }];
    }, { executeOnce: true });
    w.execWf('Apply changes', '71-apply-changes', { wait: true });
    w.chain('When called', 'Get settings', 'Get lead', 'Get evidence', 'Get hypothesis', 'Draft request', 'Proceed?');
    w.connect('Proceed?', 'OpenClaw draft outreach', 0);
    w.chain('OpenClaw draft outreach', 'Check claims', 'Draft file', 'Has file?');
    w.connect('Has file?', 'Write draft', 0);
    w.connect('Has file?', 'Changes', 1);
    w.chain('Write draft', 'Changes', 'Apply changes');
    out.push(w);
  }

  // ==========================================================================
  // 77 Weekly analytics.
  // ==========================================================================
  {
    const w = new Workflow('77-research-analytics', '77 Research · weekly analytics');
    w.add('Mondays 06:10', 'n8n-nodes-base.scheduleTrigger', 1.2, { rule: { interval: [{ field: 'weeks', triggerAtDay: [1], triggerAtHour: 6, triggerAtMinute: 10 }] } });
    w.dtGet('Get settings', 'settings', [], { executeOnce: true });
    w.dtGet('Get campaigns', 'research_campaigns', [], { executeOnce: true });
    w.dtGet('Get leads', 'leads', [], { executeOnce: true });
    w.dtGet('Get approvals', 'approvals', [['entity_type', 'isNotEmpty']], { executeOnce: true });
    w.dtGet('Get outreach', 'outreach', [], { executeOnce: true });
    w.code('Report', ['leads'], async function () {
      const since = Date.now() - 7 * 86400000;
      const recent = (n, f) => $(n).all().map((i) => i.json).filter((r) => r[f] && Date.parse(r[f]) >= since);
      const cs = recent('Get campaigns', 'created_at');
      const ls = recent('Get leads', 'updated_at');
      const as = recent('Get approvals', 'decided_at');
      const os = recent('Get outreach', 'updated_at');
      const count = (rows, f) => rows.reduce((m, r) => ((m[r[f]] = (m[r[f]] || 0) + 1), m), {});
      const fmt = (m) => Object.entries(m).map(([k, v]) => `${k} ${v}`).join(' · ') || '—';
      const cost = cs.reduce((s, c) => s + Number(c.cost_actual_usd || 0), 0);
      const month = budgetCheck($('Get campaigns').all().map((i) => i.json), 0, $('Get settings').all().find((i) => i.json.setting_key === 'research_monthly_budget_usd')?.json.value, new Date().toISOString());
      const avg = ls.length ? Math.round(ls.reduce((s, l) => s + Number(l.score_total || 0), 0) / ls.length) : 0;
      const content = [
        ':chart_with_upwards_trend: **Lead research — last 7 days**',
        `Campaigns: ${cs.length} (${fmt(count(cs, 'status'))}) · provider cost ${cost.toFixed(2)} USD · month ${month.spent}/${month.budget} USD`,
        `Leads touched: ${ls.length} · avg score ${avg} · bands ${fmt(count(ls, 'band'))} · status ${fmt(count(ls, 'status'))}`,
        `Decisions: ${fmt(count(as, 'status'))}`,
        `Outreach: ${fmt(count(os, 'delivery_state'))} · responses ${os.filter((o) => o.response).length}`,
      ].join('\n');
      return [{ json: { message: { content, allowed_mentions: { parse: [] } } } }];
    });
    w.discord('Post analytics', SETTING('discord_channel_leads'), '$json.message', { onError: 'continueRegularOutput' });
    w.chain('Mondays 06:10', 'Get settings', 'Get campaigns', 'Get leads', 'Get approvals', 'Get outreach', 'Report', 'Post analytics');
    out.push(w);
  }

  return out;
}
