# 05 — Email ingestion

A dedicated mailbox is the connector for every site that has no approved API. It is **never** the user's personal inbox.

## Mailbox setup

| Option | n8n trigger | Notes |
|---|---|---|
| Gmail / Workspace (e.g. `jobs-alerts@yourdomain`) | Gmail Trigger (OAuth2), poll 1 min | Labels: `jobs/processed`, `jobs/failed`, `jobs/ignored` |
| Microsoft 365 | Microsoft Outlook Trigger (OAuth2) | Folders instead of labels |
| Other IMAP | Email Trigger (IMAP) | App password scoped to this mailbox only |
| Forwarding | Personal inbox filter → forwards alerts to the dedicated mailbox | Keeps personal mail out of the system |

Each job site's saved searches/alerts are pointed at (or forwarded to) this address.

## Flow — `20-email-ingest`

```mermaid
flowchart TD
  M[Mail trigger] --> ID{message_id already<br/>in email_messages?}
  ID -- yes --> SKIP((skip))
  ID -- no --> R[Route: email_routes<br/>sender_domain / subject_regex]
  R --> C{Classification}
  C -- job_alert / invitation --> P{Dedicated parser?}
  P -- yes --> DP[parsers/&lt;name&gt;.js<br/>1 email → N RawPostings]
  P -- no --> LLM[OpenClaw chat: extract_from_email<br/>schema + confidence]
  LLM --> CF{confidence ≥ 0.7?}
  CF -- no --> LOW[parse_status = low_confidence<br/>#job-ops manual check]
  CF -- yes --> OUT
  DP --> OUT[RawPosting items → 30-normalize-dedupe]
  C -- status_update / interview / offer / proposal_response --> LINK[Post to #job-ops<br/>Phase 2: link to posting + thread]
  C -- other --> IGN[parse_status = ignored]
  OUT --> SAVE[Upsert email_messages<br/>write message JSON to volume]
  LINK --> SAVE
  LOW --> SAVE
  IGN --> SAVE
  SAVE --> LBL[Label jobs-processed]
```

## What is extracted

For every job found in an email: `source` (site), `external_id`, `title`, full description (or the snippet plus the official URL when the alert is a digest), `budget`, `client/company`, `location`, `application_url`. Each job becomes one `RawPosting` with `raw_payload` = the parsed fields JSON, then follows the normal pipeline (dedupe happens **before** OpenClaw sees it).

## Routing table (`email_routes`)

Seeded from `config/seed/email_routes.csv`. Matching order: `priority` asc, then exact `sender_domain`, then `subject_regex`. Example rows:

| sender_domain | subject_regex | source_id | parser |
|---|---|---|---|
| linkedin.com | `(?i)job(s)? (alert\|for you)\|new jobs` | linkedin | dedicated:linkedin-alert |
| naukri.com | `(?i)job(s)? (alert\|match)\|recommended` | naukri | dedicated:naukri-alert |
| indeed.com | | indeed | llm_fallback |
| peopleperhour.com | | peopleperhour | llm_fallback |
| guru.com | | guru | llm_fallback |

Sender domains in the seed file are best guesses. Check them against the real alert senders once alerts arrive, and adjust the `email_routes` rows (no workflow change needed). An unmatched sender still goes through LLM extraction.

## Classification

Deterministic first (route + subject keywords such as "interview", "offer", "your proposal", "application status"), LLM classification only if ambiguous. Classes: `job_alert`, `invitation`, `recruiter`, `status_update`, `interview`, `offer`, `proposal_response`, `other`.

## Dedicated parsers

`n8n/code/parsers/<name>.js` export `parse(html, meta) → RawPosting[]`. They:
- Find job cards by anchors pointing to the site's job URL pattern (e.g. `linkedin.com/comm/jobs/view/{id}` or `/jobs/view/{id}`; `naukri.com/job-listings-…-{id}`).
- Extract title/company/location from the surrounding text.
- Never follow links or log into the site. The official URL is stored for the human to open.

Parsers are tested against **synthetic** fixtures in `n8n/code/test/fixtures/` (no real recruiter mail committed). Email templates change; parser failures (0 jobs found from a `job_alert`) fall back to LLM extraction automatically and raise a `#job-ops` notice so the parser can be updated.

## Manual intake

- Discord slash command `/addjob url:<link> title:<optional> notes:<optional pasted text>` is handled by `50-discord-interactions` (approvers only) and queued straight into `30-normalize-dedupe`.
- `POST /webhook/intake`, authenticated with an n8n Header Auth credential, takes `{source_id, jobs:[{title, url, company, location, budget_text, description}]}`. OpenClaw's MCP research results and other tools use it.
- Forwarded email containing only a URL → treated as manual intake.
- The system stores the URL and any text the user pasted. It does **not** log in to the site to fetch the page; for sources with a Discovery API (Greenhouse, Lever, Himalayas…) the URL is resolved through that official API instead.

## Privacy

- Message files (`/data/artifacts/email/…/*.json`) are kept for 90 days. Rows keep only the sender domain, never full addresses.
- Recruiter personal data is never posted to Discord beyond name + company.
