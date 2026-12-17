# 03 — Data model (n8n Data Tables)

n8n **Data Tables** are the system of record. They live in n8n's own Postgres database and are accessed with the *Data Table* node (insert / update / upsert / get / delete rows).

## Constraints that shape the design

| Constraint | Consequence |
|---|---|
| Column types are `string`, `number`, `boolean`, `date` | Arrays are stored as CSV; nested objects as JSON strings with a `_json` suffix. |
| No unique constraints, no foreign keys | Identity is enforced by **Upsert** on deterministic key columns (`posting_key`, `approval_id`, …). Relations are by key string. |
| Instance-wide storage cap (`N8N_DATA_TABLES_MAX_SIZE_BYTES`, 200 MB default in n8n 2.x) | Rows stay small: full descriptions, packages and emails go to the artifacts volume; rows store paths. Nightly retention. |
| No SQL joins / aggregation in the node | Reporting is done by small n8n workflows or by reading Postgres read-only. |

The definitions below are mirrored in machine-readable form in [`config/data-tables.json`](../../config/data-tables.json), which `scripts/n8n-sync.mjs` uses to create the tables and load the seeds. Workflows reference tables **by name** (Data Table node v1.1 "By Name" mode), so importing them needs no ID mapping.

## Canonical `Posting`

```mermaid
erDiagram
  sources ||--o{ postings : "source_id"
  company_boards ||--o{ postings : "board_id"
  postings ||--o| evaluations : "posting_key"
  postings ||--o{ proposals : "posting_key"
  proposals ||--o{ approvals : "proposal_id"
  approvals ||--o{ actions_log : "approval_id"
  email_messages }o--o{ postings : "posting_keys (CSV)"
  runs }o--|| sources : "source_id"
```

### `postings`

| Column | Type | Notes |
|---|---|---|
| posting_key | string | `sha256(source_id|external_id)` — upsert key |
| content_hash | string | `sha256(norm(title)|norm(company)|norm(location))` — cross-source dedup |
| source_id | string | e.g. `himalayas`, `greenhouse:acme` uses `source_id=greenhouse` + `board_id` |
| board_id | string | for company boards, else empty |
| external_id | string | source's own ID |
| url | string | canonical official URL (tracking params stripped) |
| title | string | |
| company | string | employer or client |
| location | string | free text as published |
| remote_type | string | `remote` · `hybrid` · `onsite` · `unknown` |
| timezone_hint | string | e.g. `UTC-5..UTC+1` |
| employment_type | string | `full_time` · `part_time` · `contract` · `freelance_fixed` · `freelance_hourly` · `internship` · `unknown` |
| budget_min / budget_max | number | |
| currency | string | ISO 4217 |
| rate_type | string | `fixed` · `hourly` · `annual` · `monthly` · `unknown` |
| skills | string | CSV, lower-case |
| description_excerpt | string | plain text, ≤ 4 000 chars |
| description_path | string | `/data/artifacts/postings/{posting_key}.txt` |
| attribution | string | required attribution text (Remote OK, Remotive) |
| posted_at / expires_at | date | |
| status | string | see state list below |
| status_reason | string | why it was filtered, errored or superseded (e.g. `exclude_keyword:unpaid`, `score_below_threshold:65`) |
| duplicate_of | string | canonical `posting_key` when `status=duplicate` |
| first_seen_at / updated_at | date | |

**Status values:** `new`, `duplicate`, `filtered`, `evaluating`, `scored`, `in_review`, `approved`, `rejected`, `submitted`, `applied_manually`, `closed`, `expired`, `error`.

```mermaid
stateDiagram-v2
  [*] --> new
  new --> duplicate
  new --> filtered
  new --> evaluating
  evaluating --> scored
  evaluating --> error
  scored --> in_review: score >= threshold
  scored --> filtered: score < threshold
  in_review --> approved
  in_review --> rejected
  approved --> submitted: Full API
  approved --> applied_manually: Discovery / Alert
  submitted --> closed
  applied_manually --> closed
  new --> expired
  in_review --> expired
```

## Supporting tables

### `sources`
`source_id` (key), `name`, `category` (`freelance`·`remote_board`·`portal`·`company_board`·`manual`), `tier` (`full_api`·`discovery`·`alert`), `mechanism` (`api`·`rss`·`json_feed`·`mcp`·`email`·`webhook`), `adapter_workflow` (file name), `adapter_workflow_id` (n8n workflow ID, filled by `n8n-sync.mjs`; the dispatcher skips sources without it), `enabled` (bool), `allow_submit` (bool), `poll_minutes` (number), `last_cursor`, `last_success_at` (date), `error_count` (number), `phase` (number), `notes`.

### `company_boards`
`board_id` (key, e.g. `greenhouse:acme`), `platform`, `identifier`, `company_name`, `enabled`, `last_polled_at`.

### `filters`
`filter_id` (key), `kind` (`include_keyword`·`exclude_keyword`·`min_budget`·`min_hourly`·`allowed_remote`·`allowed_employment`·`timezone_window`·`design_only_exclusion`·`score_threshold`), `value`, `enabled`. Seeded from `config/seed/filters.json`.

### `evaluations`
`posting_key` (key), `score` (0–100), `fit_band` (`strong`·`possible`·`weak`·`reject`), `rationale`, `appwithai_modules` (CSV), `risks`, `model_version`, `prompt_version`, `evaluated_at`.

### `proposals`
`proposal_id` (key, `{posting_key}:v{n}`), `posting_key`, `version`, `summary`, `package_path`, `mmd_path`, `proposal_text_path`, `bid_amount`, `bid_currency`, `bid_period_days` (suggested by OpenClaw and shown to the approver before any submission), `created_at`.

### `approvals`
`approval_id` (key, UUID), `posting_key`, `proposal_id`, `discord_message_id`, `discord_channel_id`, `action` (`submit`·`open_link`·`reject`·`snooze`·`regenerate`), `status` (`pending`·`approved`·`rejected`·`expired`·`executed`·`failed`), `nonce`, `decided_by`, `decided_at`, `expires_at`, `snooze_until`.

### `actions_log` (append-only)
`action_id` (key), `approval_id`, `posting_key`, `source_id`, `endpoint`, `request_hash` (sha256 of the request body — not the body), `response_code`, `result` (`success`·`failure`), `error`, `dry_run` (bool), `executed_at`.

### `email_messages`
`message_id` (key, RFC 5322 Message-ID), `mailbox`, `sender_domain`, `subject`, `detected_source`, `classification` (`job_alert`·`invitation`·`recruiter`·`status_update`·`interview`·`offer`·`proposal_response`·`other`), `parser` (`dedicated:<name>`·`llm_fallback`), `parse_status` (`parsed`·`low_confidence`·`failed`·`ignored`), `posting_keys` (CSV), `message_path` (JSON copy of headers, text and HTML on the volume), `received_at`.

### `email_routes`
`route_id` (key), `sender_domain`, `subject_regex`, `source_id`, `parser`, `priority`.

### `runs`
`run_id` (key), `workflow`, `source_id`, `started_at`, `finished_at`, `fetched`, `new`, `duplicates`, `filtered`, `errors`, `error_message`.

### `settings`
`setting_key` (key), `value`. **Non-secret** runtime configuration read by workflows: Discord channel and approver IDs, the Discord public key, the score threshold, the approval TTL, `dry_run_submissions`, the OpenClaw base URL, the Freelancer bidder ID and the Gmail label ID. Seeded from `config/seed/settings.csv`. This is needed because `N8N_BLOCK_ENV_ACCESS_IN_NODE=true` keeps env vars out of workflows. Secrets never go here.

### Lead-research tables

Ten more tables (`research_campaigns`, `research_interactions`, `research_reports`, `organizations`, `leads`, `lead_evidence`, `solution_hypotheses`, `outreach`, `audit_events`, plus new columns on `approvals`) are described in [11 Lead research](11-lead-research.md#data-model-spec-13). Research approvals share the `approvals` table and are marked by a non-empty `entity_type`.

## Identity & dedup keys

```
posting_key  = sha256( source_id + "|" + external_id )
content_hash = sha256( norm(title) + "|" + norm(company) + "|" + norm(location) )
norm(s)      = lower-case, strip accents, strip punctuation, collapse whitespace,
               drop seniority noise words ("remote", "urgent", "hiring")
```

When `external_id` is missing (some alert emails) it is derived as `sha256(canonical_url)`.

## Artifacts volume layout

```
/data/artifacts/
  postings/{posting_key}.txt           full plain-text description
  packages/{posting_key}/v{n}/package.md
  packages/{posting_key}/v{n}/proposal.md
  packages/{posting_key}/v{n}/model.mmd   (only when actually generated)
  email/{yyyy}/{mm}/{sha256(message_id)}.json   headers + text + html
  archive/{yyyy-mm-dd}/postings.jsonl  retention archive
```

## Capacity & retention

- Target average row size < 6 KB for `postings`; ~20 000 live postings ≈ 120 MB. Set `N8N_DATA_TABLES_MAX_SIZE_BYTES` accordingly (e.g. 524288000 = 500 MB) and verify the instance default at deployment.
- `90-retention` (nightly):
  - `filtered`, `duplicate`, `expired`, `rejected` postings not updated for 30 days → append to `archive/…/postings.jsonl` and delete the row (the matching `.txt` files are pruned by the same host cron).
  - `pending` approvals past `expires_at` → `expired`.
  - `runs` older than 14 days → delete.
  - `email_messages` rows older than 90 days → delete (PII minimization). Message files are pruned by a host cron (`find /data/artifacts/email -mtime +90 -delete`), because n8n 2.x has no file-delete node enabled by default.
  - `actions_log` and `approvals` are never deleted (audit).
- Size: n8n itself warns near the cap (`N8N_DATA_TABLES_WARNING_THRESHOLD_BYTES`). `GET /api/v1/data-tables` returns `sizeBytes` per table, for monitoring.

## Migration trigger to a Postgres `jobs` schema

Move off Data Tables when any of these hold: usage > 80 % of cap after retention; need for SQL reporting joins; need for vector/semantic dedup (pgvector); > 5 concurrent writers causing upsert races. The adapter/normalizer contracts are unaffected; only the Data Table nodes are swapped for Postgres nodes.
