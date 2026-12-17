# 11 — Internet lead research

> **Status: implemented as workflows 70–77 on the existing stack** (Phases 1–3 of the spec). Phases 4–6 (AppWithAI `.mmd` model generation from a brief, a delivery connector for outreach, learning loops) are not built. Spec sections 1–6 arrived truncated; what they would have said is not invented here (see [Open points](#open-points)).

This extension adds **outbound lead discovery** next to the inbound job/project pipeline (docs 00–10). An operator starts a research campaign from Discord. A deep-research provider investigates the market. n8n extracts **evidence-backed leads**, scores them, maps each qualified lead to an AppWithAI solution hypothesis, and every step that costs money or contacts anyone waits for its own Discord approval.

## No architecture change

The spec was mapped onto the components that already exist; nothing new is deployed except one optional external API.

| Spec asks for | Implemented with (existing architecture) |
|---|---|
| Storage for campaigns, leads, evidence, approvals, audit | **n8n Data Tables on Postgres** (doc 03), 10 new tables; the shared `approvals` table gains `entity_type/entity_id/requested_action/content_hash` |
| Object storage for reports and artifacts | The existing **artifacts volume** (`/data/artifacts/research/…`, `/data/artifacts/leads/…`). A bucket can replace it later without touching the tables (they store paths) |
| OpenClaw command agent → n8n | OpenClaw stays the on-prem gateway (doc 06). It can call `POST /webhook/research/command` on the **internal network**, authenticated with an n8n Header Auth credential, plus `X-Timestamp` (±5 min, replay window) and `X-Idempotency-Key`. Only read/propose commands are accepted there; approvals only come from Discord |
| Strict extraction / scoring / brief / outreach drafting | The same OpenClaw `openclaw/jobs` chat-completions call as evaluation (doc 06), with new JSON schemas and prompts, validated in n8n |
| Discord commands and buttons | The existing interactions webhook `50` (Ed25519, approver allowlist, nonce + expiry, doc 07) routes research commands and buttons to `70` |
| Failure monitor | The existing **`00-error-handler`** (Discord `#job-ops` alert with execution link) is the error workflow of 70–77; timeouts and provider failures are posted by `73` |
| Queue and concurrency | n8n queue mode (Redis + workers, doc 09) plus `research_max_concurrent` per provider |
| Pause | `settings.system_paused`, honoured by `01` (schedules), `60` (external actions), `72` (research starts) and `70` |

## Flow

```mermaid
flowchart LR
  CMD[Discord /research] --> W50[50 interactions<br/>verify + allowlist]
  OC[OpenClaw agent] -- header auth + timestamp + idempotency key --> W70
  W50 --> W70[70 research commands<br/>validate · plan card]
  W70 -- approve_research<br/>content hash checked --> W72[72 research start<br/>budget · concurrency]
  W72 --> GEM[(Gemini Deep Research<br/>Vertex Interactions API)]
  W73[73 poller · every 5 min] --> GEM
  W73 -- completed --> W74[74 extraction<br/>evidence rule · score]
  W73 -- failed / timeout --> OPS[#job-ops]
  W74 --> CARD[Discord lead cards<br/>approve · research more · reject]
  CARD -- approve_lead --> B["/lead build-appwithai (owner)"]
  B --> W75[75 AppWithAI brief<br/>owner approval, hash-bound]
  W75 -- approve_brief --> W76[76 outreach draft<br/>claim check · owner approval]
  W76 -. no send node; disabled .-> SEND[/outreach send/]
  W71[71 apply changes<br/>upserts + audit_events] --- W70 & W72 & W73 & W74 & W75 & W76
```

## Campaign record

| Field | Meaning |
|---|---|
| `campaign_id` | `C-` + sha256(source, idempotency key, parent lead): the same Discord interaction or OpenClaw key never creates two campaigns |
| `objective`, `industries`, `geographies`, `icp`, `name` | From `/research`. The objective must be ≥ 15 characters and is refused if it mentions passwords, cookies, logins or CAPTCHAs |
| `provider`, `agent_id`, `prompt` | `settings.research_provider` / `research_agent_id`; the prompt is rendered from `openclaw/prompts/research_campaign.md` and is part of the approved content |
| `requested_by`, `guild_id`, `channel_id` | Discord identity of the requester |
| `cost_ceiling_usd`, `cost_estimate_usd`, `cost_actual_usd` | Ceiling (default `research_default_cost_ceiling_usd`, never above the monthly budget); estimate from settings; actual from provider usage when reported |
| `status` | `awaiting_approval → approved → researching → extracting → completed` (an approved campaign waiting for a free slot stays `approved` with `status_reason=queued_concurrency_limit`), or `rejected · cancelling · cancelled · failed · timeout` |
| `parent_lead_id` | Set for follow-up research on one lead |

## Lead-discovery signals (spec §7)

| Signal | Examples | AppWithAI opportunity |
|---|---|---|
| Expansion | New locations, branches, facilities, franchises or distribution centres | Multi-site operations, approvals, inventory, scheduling, consolidated reporting |
| Manual processes | Public requests mentioning spreadsheets, email approvals, paper forms, duplicated entry | Replace fragmented records with forms, rules, workflows and dashboards |
| Hiring signals | Roles for operations analysts, ERP administrators, reporting specialists, process transformation | A focused business application where the need is not merely staff augmentation |
| Regulatory change | New reporting, audit, traceability, consent or documentation obligations | Compliance records, state transitions, evidence retention, management reports |
| Procurement notices | RFPs, tenders, requests for business systems or workflow modernisation | A requirements-aligned application model and traceable response |
| Customer complaints | Repeated complaints about booking, delivery, billing, status visibility, service coordination | Customer service, case management, scheduling and SLA workflows |
| Technology gaps | Disconnected legacy systems, spreadsheet exports, duplicate databases, no mobile access | A unified role-based application with APIs and reporting |
| Growth funding | Funding, acquisition or rapid customer growth with visible operating complexity | Scalable operational system, approvals, management dashboards |
| Industry directories | Verified organisations in a target sector and geography | **Market mapping only**: needs evidence of a business problem before qualification |
| Freelance and job postings | Requests to build ERP, CRM, inventory, reporting, workflow or management systems | Direct, high-intent opportunity. Already covered by the inbound pipeline (docs 01–04) |

## Evidence and qualification (spec §8)

A company appearing in a directory is **not**, on its own, a qualified lead. Each lead needs **at least one direct source, or two independent indirect sources**, that show a relevant operational need. For each piece of evidence the system keeps:

- source URL, title, publication date (when available) and retrieval date
- the supporting excerpt or a faithful summary
- **which claim** it supports

| Score component | Weight | Assessment |
|---|---|---|
| Evidence quality | 30 % | Primary source, recency, specificity, corroboration |
| Business pain | 20 % | A clear operational problem that software can materially improve |
| AppWithAI fit | 25 % | Need for structured data, forms, rules, workflow, reporting, access control |
| Commercial intent | 15 % | Active procurement, hiring, expansion, funding or an explicit project request |
| Reachability | 10 % | A legitimate organisational contact route, **without collecting sensitive personal data** |

Thresholds: **80–100** high priority · **65–79** needs review · **40–64** research-only · **< 40** rejected. **No score can override missing evidence**: a lead that fails the evidence rule is never qualified, whatever its score.

## AppWithAI solution mapping (spec §9, partly legible)

Every qualified lead gets a **solution hypothesis** explaining why AppWithAI fits. It stays provisional until a person reviews it and must be based on the evidence. These areas were legible in the spec, and they match the inbound package (doc 06):

- Entities and relationships (data dictionary) · roles: who reviews, approves, disputes · states and transitions
- Business rules: validation, mandatory conditions, calculations · forms, sections, enumerations
- Workflows: approvals, notifications, escalation
- Reports and dashboards: operational, compliance and management metrics
- Integrations: identity, communications, accounting, external APIs
- Delivery: links to the model, demo and package, only when they actually exist


## Discord commands (spec §10)

Definitions: [`config/discord-commands.json`](../../config/discord-commands.json); register them with `node scripts/register-discord-commands.mjs` (bot token from the environment for that call only). Every command needs the server **and** channel allowlists (`discord_guild_ids`, `discord_command_channel_ids`; empty or placeholder = deny) and a reviewer or owner ID.

| Command | Purpose | Who / approval |
|---|---|---|
| `/research objective:… [industries] [geographies] [icp] [name] [cost_ceiling]` | Propose a campaign; posts a plan card with cost and content hash | Reviewer proposes; **a reviewer approves the card** (an **owner** if the month would exceed `research_monthly_budget_usd`) |
| `/research-status [campaign_id]` | Status, cost and reason per campaign | Reviewer |
| `/research-cancel campaign_id` | Cancel a proposed, approved (waiting) or running campaign | Owner |
| `/leads [min_score] [campaign_id] [band] [status]` | Top 15 leads | Reviewer |
| `/lead evidence lead_id` | Every claim with source, publisher, dates | Reviewer |
| `/lead approve · reject lead_id [reason]` | Decide a lead (rejection needs a reason, kept for tuning) | Reviewer |
| `/lead research-more lead_id [focus] [cost_ceiling]` | Follow-up campaign | **Always** a new plan approval |
| `/lead build-appwithai lead_id` | Build the AppWithAI brief for an approved lead | Owner; the brief then needs owner approval |
| `/outreach draft lead_id` | Draft from an **approved** brief | Owner; the draft needs owner approval |
| `/outreach send lead_id` | Reply only: nothing is sent | Disabled (`outreach_send_enabled=false`, no delivery connector, no send node) |
| `/system pause · resume` | Stop schedules, research starts and external actions | Owner |

**Separate approvals.** Each approval row covers one entity and one action (`requested_action`) and stores the sha256 of the exact content approved (`content_hash`: campaign plan incl. prompt and ceiling, brief markdown, outreach draft). Before acting, n8n recomputes the hash; a changed item needs a new card. Deciding rotates the nonce, so older buttons go stale, and approving a lead never authorises a brief, nor a brief an outreach.

## Gemini Deep Research connector (spec §11)

- **API**: `POST {research_api_base}/projects/{research_gcp_project}/locations/{research_location}/interactions` with `{agent, input, background: true, store: true}`; `73` polls `GET …/interactions/{id}` every 5 minutes. Deep Research runs in `global`.
- **Credential**: n8n **Google Service Account** credential (`googleApi`, name *Google Vertex AI (Service Account)*, scope `https://www.googleapis.com/auth/cloud-platform`), stored only in n8n. No key file in the repo, Discord or chat.
- **Guards in `72`**: pause, plan approval + content hash, project configured, `research_max_concurrent` (extra approved campaigns wait, still `approved`, and `73` starts them), month-to-date budget. The create call is **not retried automatically** (it costs money); a failure marks the campaign `failed` and alerts `#job-ops`.
- **Timeout / cancel**: `research_timeout_hours` (default 6) → `timeout`; `/research-cancel` calls the cancel endpoint.
- **Output**: `report.md` and `citations.json` under `/data/artifacts/research/{campaign_id}/`, a `research_reports` row, then strict extraction in `74`.
- **Unverified (Preview API)**: the exact cancel path and the response field names were not confirmed against Google's reference; `parseResearchInteraction` accepts several shapes (`status`/`state`, `outputs[].text`, annotations/citations). Verify with one real interaction before relying on it.
- **Fallback / provider contract**: campaigns, reports and leads are provider-neutral (`provider` column, report path + citations). A grounded-search provider can be added as another branch of `72`/`73` producing the same report contract.
- **Egress**: campaign prompts go to Vertex AI, and extraction/scoring/brief/draft prompts go to the OpenAI API through OpenClaw (unless the `local-llm` profile is used). Campaign prompts contain only public, non-confidential context.

## Workflows (spec §12)

| Spec workflow | n8n workflow | Trigger → result |
|---|---|---|
| Research command intake | `70-research-commands` | Discord (via `50`) or OpenClaw webhook → validated campaign / answers |
| Research plan approval | `70` (plan card) + button in `50` → `70` | New campaign → Discord plan and cost approval |
| Gemini research start | `72-research-start` | Approved plan → interaction id, `researching` (or waits for a slot) |
| Research poller | `73-research-poller` (5 min) | Completed report, failed state, or timeout escalation; starts queued campaigns |
| Report extractor | `74-lead-extraction` (OpenClaw `extract_leads`) | Normalised organisations and cited claims |
| Lead validator | `74` (evidence rule) | Evidence-complete leads, or **quarantined** failures |
| AppWithAI fit scorer | `74` (OpenClaw `score_lead`) | Component scores, weighted total, band, reasons, solution hypothesis |
| Discord digest | `74` → `71` | Lead cards with buttons + campaign summary |
| AppWithAI brief builder | `75-appwithai-brief` | Brief markdown (versioned, hashed) + owner approval card |
| Outreach draft | `76-outreach-draft` | Draft with per-claim evidence check + owner approval card (no send) |
| Failure monitor | `00-error-handler` + `73` alerts | Discord alert, execution link, failed/timeout status |
| Weekly analytics | `77-research-analytics` (Mon 06:10) | Research cost, lead quality, approvals, outcomes |
| (generic writer) | `71-apply-changes` | Upserts, `audit_events`, follow-up workflows, Discord posts |

Retention runs in `90-retention`: reports, leads and their evidence past `retention_until` (`lead_retention_days`, default 180) are deleted; leads in approved/brief stages are kept until a person decides. Report files on the artifacts volume are removed by the host backup/retention job (doc 09).

## Data model (spec §13)

All in n8n Data Tables ([`config/data-tables.json`](../../config/data-tables.json)); keys are deterministic so every write is an idempotent upsert.

| Spec entity | Table | Key |
|---|---|---|
| ResearchCampaign | `research_campaigns` | `campaign_id` |
| ResearchInteraction | `research_interactions` | `interaction_id` (provider id) |
| ResearchReport | `research_reports` | `report_id` (`R-{campaign}`), paths to report and citations |
| Organization | `organizations` | `org_key` (website domain, else normalised name) |
| Lead | `leads` | `lead_id` (from `org_key`): score components, total, band, `evidence_ok`, status, `retention_until` |
| Evidence | `lead_evidence` | `evidence_id` (lead + URL + claim) |
| SolutionHypothesis | `solution_hypotheses` | `hypothesis_id` (lead + version), `brief_path`, `brief_hash` |
| Approval | `approvals` (shared) | `approval_id`; entity, requested action, reviewer, decision, reason, **content hash**, timestamps |
| Outreach | `outreach` | `outreach_id`; `draft_hash`, `approved_hash`, `claim_check`, `delivery_state` |
| AuditEvent | `audit_events` | `event_id`; actor, action, entity, before/after hash, correlation id |

## Security (spec §14)

| Requirement | How |
|---|---|
| OAuth / service accounts / API keys only; no passwords via Discord | Google service-account credential and header-auth credentials live only in n8n's encrypted store; `/research` refuses credential-related objectives |
| Encrypted credentials and storage; key backup | `N8N_ENCRYPTION_KEY` backed up with (but stored apart from) the Postgres dump (docs 08, 09) |
| OpenClaw tool allowlist | The `jobs` agent has `skills: []` and every tool group denied (doc 06); it cannot call HTTP, shell or databases. The command webhook accepts only read/propose commands |
| Signed webhooks, replay, idempotency | Header-auth secret, `X-Timestamp` ±300 s, `X-Idempotency-Key` → deterministic campaign id |
| Discord allowlists | Server, channel, reviewer and owner IDs in `settings`; placeholders deny |
| Organisation-level data only | Prompts and schemas ask for public organisational contact routes; no personal profiles are stored |
| Source terms, robots, rate limits, expiry | Research is done by the provider; n8n fetches no third-party pages. Retention deletes expired data |
| Untrusted web content / prompt injection | Reports are passed as data to schema-bound extraction; output is validated; evidence rule and claim check are deterministic code, not model judgement |
| Separate, content-bound approvals | See [Discord commands](#discord-commands-spec-10) |
| Outreach send | Disabled; no send node exists |

## Non-functional requirements (spec §15)

- **Recovery**: state is in Postgres; approvals and campaigns survive restarts; `73` resumes polling.
- **Idempotency**: deterministic keys + upserts everywhere; follow-ups keyed by interaction id.
- **Discord 3-second rule**: `70` decides from Data Tables only and returns at once; writes and provider calls run in `71`/`72` without waiting.
- **Concurrency**: n8n queue mode + `research_max_concurrent`.
- **Observability**: `audit_events` with correlation id (Discord interaction id or idempotency key); cost per campaign; weekly digest.
- **Explainability**: every lead keeps component scores, reasons and cited evidence (`/lead evidence`).
- **Testability**: `n8n/code/test/leads.test.js` and `workflows.test.js` run the generated Code nodes (evidence rule, scoring, approval hashing, allowlists, pause, no-send).
- **Cost control**: per-campaign ceiling and monthly budget.

## Acceptance criteria (spec §16) — status

| Criterion | Status |
|---|---|
| A campaign cannot start without an approved, unchanged plan | Done (hash check in `70` and `72`), tested |
| Leads without evidence are quarantined whatever the score | Done (`leadBand`), tested |
| Every lead shows score components, reasons and sources | Done |
| Separate approvals for research, lead, brief, outreach | Done, tested |
| Nothing is sent to prospects | Done (no send node), tested |
| Pause stops schedules, starts and external actions | Done, tested |
| Works against a real Gemini Deep Research interaction | **Not verified** (needs a Google Cloud project and credential) |

## Phases (spec §17)

1–3 (campaigns, extraction/scoring/review, briefs and drafts) are implemented. 4 (`.mmd` AppWithAI model from an approved brief), 5 (authorised delivery connector with final approval) and 6 (learning from rejections and outcomes) are open; see [10](10-roadmap.md).

## Infrastructure prerequisites (spec §18)

| Item | Where |
|---|---|
| Discord bot token, public key, server/channel/owner/reviewer IDs | n8n credential *Discord Bot*; `settings` rows |
| OpenClaw gateway config and token | `openclaw/openclaw.json5`, `OPENCLAW_GATEWAY_TOKEN` (bootstrap creates the n8n credential) |
| Research webhook secret | n8n credential *Research Command Webhook (Header Auth)* |
| n8n encryption key, Postgres credentials | `.env` (doc 09) |
| HTTPS webhook URL | Caddy (doc 09) |
| Google Cloud project with billing and Vertex AI, service account with `cloud-platform` scope | n8n credential *Google Vertex AI (Service Account)*; `research_gcp_project` setting |
| Report storage | Artifacts volume (bucket optional later) |

## Open points

1. Spec §§1–6 (scope, roles, lifecycle) were not received; the lifecycle above is the implemented one.
2. Verify the Interactions API cancel path and response fields with one real call (see connector section).
3. Confirm the Vertex AI project, budget values and whether Google Cloud egress is acceptable next to the OpenAI model calls made by OpenClaw.
