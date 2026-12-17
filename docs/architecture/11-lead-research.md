# 11 — Internet lead research (proposed extension)

> **Status: draft from the owner's spec, partly incomplete.** Sections 1–6, part of 9, all of 10 and the end of 12 of the source spec arrived **truncated or garbled**. Those parts are listed under [Gaps](#gaps-to-resolve) and are not invented here. Nothing in this doc is implemented yet.

This extension adds **outbound lead discovery** next to the inbound job/project pipeline (docs 00–10). An operator starts a research campaign from Discord. A deep-research provider investigates the market. n8n extracts **evidence-backed leads**, scores them, maps each qualified lead to an AppWithAI solution hypothesis, and every step that costs money or contacts anyone waits for Discord approval.

## Flow

```mermaid
flowchart LR
  CMD[Discord /research] --> OC[OpenClaw<br/>command agent]
  OC -- authenticated webhook --> IN[n8n: Research command intake]
  IN --> PA[n8n: Research plan approval<br/>plan + cost ceiling in Discord]
  PA -- approved --> GS[n8n: Gemini research start<br/>background interaction]
  GS --> PO[n8n: Research poller<br/>scheduled]
  PO -- completed --> EX[n8n: Report extractor<br/>strict extraction]
  PO -- failed / timeout --> OPS[#job-ops escalation]
  EX --> Q[Evidence check + lead score]
  Q --> RV[Discord: /leads, /lead evidence,<br/>/lead approve · reject]
  RV -- approved --> SB[Solution hypothesis<br/>+ /lead build-appwithai]
  SB --> OD[/outreach draft<br/>owner approval/]
  OD -. disabled initially .-> OS[/outreach send<br/>separate final approval/]
```

## Campaign record (fields from the spec)

| Field | Meaning |
|---|---|
| Provider | Gemini Deep Research, standard Gemini with grounded search, or another configured provider |
| Requested by | Discord user ID and server/workspace identity |
| Cost ceiling | Maximum provider spend or token/search budget before a new approval is required |
| *(other fields)* | Lost in the truncated part of the spec. See [Gaps](#gaps-to-resolve) |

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

## Discord commands (spec §10, headings lost)

| Command | Purpose | Approval |
|---|---|---|
| `/research` | Start a new research campaign (with a cost estimate) | *(lost in spec)*, assumed: owner approval of plan + cost ceiling |
| `/research-status` | Show provider status and current findings | None |
| `/research-cancel` | Cancel an active provider interaction | Explicit owner action |
| `/leads` | List leads by score, industry, location or campaign | None |
| `/lead evidence` | Show every claim and its supporting source for one lead | None |
| `/lead approve` | Allow solution-brief preparation | Reviewer or owner |
| `/lead reject` | Reject with a reason (used for later tuning) | Reviewer or owner |
| `/lead research-more` | Launch targeted follow-up research | Cost approval when the threshold is exceeded |
| `/lead build-appwithai` | Generate the AppWithAI modelling prompt and model work item | Owner approval |
| `/outreach draft` | Create a personalised, evidence-based outreach draft | Owner approval |
| `/outreach send` | Invoke an authorised delivery connector | **Separate final approval. Disabled initially** |
| `/system pause` | Stop schedules and mutating actions | Owner only |

These reuse the existing interaction verification (Ed25519, approver allowlist, nonce + expiry) from [07](07-discord-approval.md).

## Gemini Deep Research connector (spec §11)

As specified (to be verified against Google's documentation when implemented):

- **API**: Gemini Interactions API through Vertex AI, `projects/{project}/locations/{location}/interactions`. n8n submits with `background=true`, `stream=false`, stores the interaction ID, and polls the GET interaction endpoint.
- **Agent identifier**: configurable (a `settings` row). Initial value `deep-research-preview-04-2026`.
- **Prompt**: requires traceable sources, separates fact from inference, forbids guessing unavailable data, and produces a report suitable for downstream extraction.
- **Credential**: Google OAuth2 or a service account with the `cloud-platform` scope, **stored only in n8n's credential store** (same rule as doc 08).
- **Execution**: asynchronous, with polling, timeout, cancellation and retry handling.
- **Retention**: record the provider's retention behaviour, and never submit confidential information.
- **Output**: store the full report and citation metadata on the artifacts volume. Then run **strict extraction**, because the research agent does not guarantee structured output. Extraction is a job for the on-prem OpenClaw `jobs`-style agent with a JSON schema and validation, like doc 06.
- **Fallback**: standard Gemini grounded search, or another provider with the same campaign and report contract.
- **Preview risk**: the managed Deep Research agent is Preview/Pre-GA. Google says Preview capabilities may change and are not meant as a stable production dependency. The first implementation is therefore an **evaluation pipeline** behind a provider abstraction with a fallback.

Unlike the rest of the stack, this sends research prompts to an external provider. Campaign prompts must contain only public, non-confidential context.

## n8n workflow inventory (spec §12, truncated)

| Workflow | Trigger | Result |
|---|---|---|
| Research command intake | Authenticated OpenClaw webhook | Validated research campaign |
| Research plan approval | New campaign | Discord plan and cost approval |
| Gemini research start | Approved plan | Provider interaction ID and `researching` status |
| Research poller | Scheduled | Completed report, failed state, or timeout escalation |
| Report extractor | Completed report | Normalised can… *(truncated)* |
| *(rest)* | | Lost in the spec |

## Proposed Data Tables (to confirm)

| Table | Key | Purpose |
|---|---|---|
| `research_campaigns` | `campaign_id` | Query/plan, provider, agent id, requested_by, guild, cost ceiling, status, interaction id, report path |
| `leads` | `lead_id` (sha256 of normalised org + domain) | Organisation, industry, location, signals, score components, total, band, status |
| `lead_evidence` | `evidence_id` | lead_id, claim, url, title, published_at, retrieved_at, excerpt, direct/indirect |
| `solution_hypotheses` | `hypothesis_id` | lead_id, version, entities/roles/workflows summary, package path, review status |

## Gaps to resolve

1. Spec sections **1–6** (scope, goals, roles, campaign lifecycle and the full campaign field list) were not received.
2. Section **9** (solution mapping) arrived garbled. The list above is a best-effort reading.
3. Section **10**'s heading and the `/research` approval column were lost.
4. Section **12** stops at "Report extractor → Normalized can…". Remaining workflows are unknown.
5. Decide whether outreach contact data is limited to organisational routes (spec: "without collecting sensitive personal data") and how long lead evidence is retained.
6. Confirm the Vertex AI project and location, and whether Google Cloud egress is acceptable alongside the on-prem OpenClaw/Ollama design.
