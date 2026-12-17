# 04 — Pipeline

Every source enters the same controlled pipeline.

```mermaid
flowchart TD
  T1[Schedule: 01-dispatcher] --> D{For each enabled source<br/>due by poll_minutes}
  D --> A[Adapter sub-workflow<br/>10-/11-/12-…]
  T2[Mail trigger: 20-email-ingest] --> EP[Route + parse] --> RP
  T3[Webhook: /webhook/intake<br/>/addjob · OpenClaw MCP results] --> RP
  A --> RP[RawPosting items]
  RP --> N[30-normalize-dedupe<br/>normalize + canonical URL]
  N --> K{posting_key exists?}
  K -- yes --> UPD[Update mutable fields<br/>expires_at · updated_at] --> STOP1((done))
  K -- no --> H{content_hash exists<br/>for another source?}
  H -- yes --> DUP[status = duplicate<br/>duplicate_of = canonical] --> STOP2((done))
  H -- no --> PF{Deterministic prefilter}
  PF -- fail --> FIL[status = filtered + reason] --> STOP3((done))
  PF -- pass --> EV[40-evaluate-generate<br/>OpenClaw chat: evaluate]
  EV --> S{score ≥ threshold?}
  S -- no --> FIL
  S -- yes --> G[OpenClaw chat: generate_package<br/>write artifacts]
  G --> DR[Discord #job-review<br/>approval row = pending]
  DR --> DEC{Decision<br/>50-discord-interactions}
  DEC -- Approve & Submit --> X[60-execute-action<br/>guarded API submit]
  DEC -- Open link / Mark applied --> MA[status = applied_manually]
  DEC -- Regenerate --> G
  DEC -- Reject --> RJ[status = rejected]
  DEC -- Snooze --> SN[re-post after 24 h]
  X --> ST[Status tracking<br/>API poll + status emails]
  MA --> ST
```

## Stage details

### 1. Schedule / trigger — `01-dispatcher`
- *Schedule Trigger* every 10 min.
- Reads `sources` where `enabled = true` and `now - last_success_at ≥ poll_minutes`.
- For `company_board` category, expands into one invocation per enabled `company_boards` row of that platform.
- Calls the adapter named in `sources.adapter_workflow` via *Execute Workflow* (wait for completion, run once per item), with a per-source concurrency of 1.
- Writes a `runs` row; updates `sources.last_cursor`, `last_success_at`, resets `error_count` on success.

### 2. Fetch — adapters
Contract in [01](01-integration-tiers.md). On failure the n8n error workflow (`00-error-handler`) increments `sources.error_count`; at **5 consecutive failures** the source is set `enabled=false` and `#job-ops` is notified.

### 3. Normalize — `30-normalize-dedupe`
- Calls `normalize/<source>.js` → canonical `Posting`.
- HTML → plain text, whitespace collapse, excerpt ≤ 4 000 chars, full text to `description_path`.
- Budget parsing (`$40–60/hr`, `₹12–18 LPA`, `€500 fixed`) → `budget_min/max`, `currency`, `rate_type`.
- Remote/timezone detection from location text and structured fields.
- `canonicalize-url.js` strips `utm_*`, `ref`, `trk`, `gclid`, fragment; forces https; lower-cases host.

### 4. Dedupe
1. **Same source** — upsert on `posting_key`; existing rows only get mutable fields refreshed.
2. **Cross-source** — look up `content_hash`. If an older row exists, mark the new one `duplicate`. The canonical row is the one whose URL is the original employer/ATS link (preference: company board > Full API > Discovery > Alert).
3. URL equality after canonicalization is treated as a duplicate as well.

### 5. Prefilter (deterministic, no LLM)
Rules from the `filters` table, evaluated in order, first failure wins (reason recorded):
- `exclude_keyword` in title/description (e.g. `unpaid`, `equity only`, `logo design`).
- At least one `include_keyword` (e.g. `crm`, `erp`, `workflow`, `internal tool`, `dashboard`, `low-code`, `business application`, `automation`, `portal`).
- `min_budget` (fixed) / `min_hourly` (hourly) when a budget is known.
- `allowed_remote`, `allowed_employment`, `timezone_window`.
- `design_only_exclusion`: design-only marketplaces/briefs without application scope.
- `expires_at` in the past.

### 6. Evaluate — OpenClaw (`evaluate` prompt)
Input: posting + AppWithAI capability profile. Output validated against `openclaw/schemas/evaluation.schema.json`. Invalid output → one retry with the validation error appended; second failure → `status = error`, `#job-ops` notice. See [06](06-openclaw.md).

### 7. Generate package — OpenClaw (`generate_package` prompt)
Only when `score ≥ score_threshold` (default **65**). Produces:

1. Requirement summary
2. AppWithAI suitability score (from evaluation)
3. Proposed entities and relationships
4. Forms and application sections
5. Business rules
6. Workflows and approval paths
7. Role-based access
8. Reports, charts and dashboards
9. Integration requirements
10. Delivery milestones
11. Personalized client proposal
12. Link to AppWithAI
13. Optional `.mmd` solution model — **only referenced if actually generated**

Artifacts written to `/data/artifacts/packages/{posting_key}/v{n}/`; `proposals` row upserted.

### 8. Discord review
See [07](07-discord-approval.md).

### 9. Action — `60-execute-action`
- **Full API + allow_submit**: run the write-action guard ([01](01-integration-tiers.md#write-action-guard-full-api-only)), call the source's submit endpoint once, log to `actions_log`, set `status=submitted`, post to `#job-actions`.
- **All others**: the Discord message carries an *Open official link* button; the user applies on the site and clicks *Mark applied* → `status=applied_manually`.

### 10. Status tracking
- Full-API sources: `61-status-poll` (Phase 2) polls bids/proposals/contracts every 2 h for postings in `submitted`.
- Email: `20-email-ingest` classifies `status_update`, `interview`, `offer`, `proposal_response`; links to a posting by URL, external ID in the body, or a fuzzy subject match against `title` + `company`; posts the update to the posting's Discord thread.

## Idempotency & concurrency

| Concern | Mechanism |
|---|---|
| Same posting fetched twice | Upsert on `posting_key` |
| Same email processed twice | Upsert on `email_messages.message_id`; label/move after processing |
| Double click on Approve | `approvals.status` checked + nonce consumed; `actions_log` lookup before submit |
| Parallel workers racing on upsert | Per-source concurrency 1 in the dispatcher; normalize/dedupe runs one item at a time per batch |
| Re-generation | New `proposals` version; previous approvals for older versions set `expired` |
