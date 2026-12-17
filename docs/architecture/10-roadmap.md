# 10 — Roadmap

```mermaid
gantt
  title Phased rollout
  dateFormat  YYYY-MM-DD
  section Phase 0
  Infra, Discord app, Data Tables, error handler, OpenClaw contract :p0, 2027-01-04, 10d
  section Phase 1
  Discovery boards + Greenhouse/Lever                               :p1a, after p0, 10d
  Alert mailbox + LinkedIn/Naukri parsers + LLM fallback            :p1b, after p0, 14d
  Evaluate + package + Discord review (no submit)                   :p1c, after p1a, 10d
  section Phase 2
  Freelancer.com API + approved bids + status tracking              :p2, after p1c, 14d
  section Phase 3
  Upwork (after API approval), partner APIs if supplied             :p3, after p2, 21d
  section Phase 4
  Fiverr scopes, remaining parsers, Ashby/Workable, webhooks        :p4, after p3, 21d
```

Dates are indicative; Phase 3 depends on Upwork's API review.

## Phase 0 — Foundation
- Compose stack running behind TLS; owner account; encryption key backed up.
- `docker compose up -d`: n8n-bootstrap creates the Data Tables, seeds and workflows.
- Discord application: bot, four channels, interactions endpoint verified (PING passes).
- `00-error-handler`, `01-dispatcher` imported.
- OpenClaw gateway reachable: `/v1/chat/completions` with model `openclaw/jobs` returns schema-valid evaluation JSON for a sample posting.

**Exit:** dispatcher runs every 10 min with zero enabled sources and no errors; Discord PING verified.

## Phase 1 — Discovery + Alerts + Review
- Adapters: Himalayas (reference), Jobicy, Remote OK, Remotive, We Work Remotely, Greenhouse, Lever.
- Alert mailbox with dedicated LinkedIn and Naukri parsers; LLM fallback for every other sender.
- Normalize/dedupe, prefilter, evaluate, generate package, Discord review. **No submit**.

**Exit:** 7 days of operation with: ≥ 95 % adapter run success; cross-source duplicate rate measured and < 2 % duplicates reaching review; ≥ 60 % of reviewed items judged relevant by the approver; zero secrets in exports.

## Phase 2 — Freelancer.com full API
- OAuth2 credential; search adapter; bid creation in `60-execute-action`; `61-status-poll`.
- `allow_submit=true` for Freelancer only after dry-run week (executor logs intended request without sending).

**Exit:** ≥ 5 approved bids executed with matching `actions_log`; zero unapproved writes; idempotency verified by double-click test.

## Phase 3 — Upwork and partner APIs
- Upwork GraphQL search + proposal submission once API key approved.
- Indeed / LinkedIn / Naukri partner adapters only if credentials are supplied; otherwise alerts remain.

**Exit:** same as Phase 2 for Upwork.

## Phase 4 — Breadth
- Fiverr (granted scopes only), dedicated parsers for high-volume alert senders (Indeed, Glassdoor, PeoplePerHour, Guru), Ashby & Workable curated boards, company RSS/webhooks, Topcoder feed.
- Evaluate migration to a Postgres `jobs` schema per [03](03-data-model.md#migration-trigger-to-a-postgres-jobs-schema).

## Scaffold status (this repository)

| Area | Status |
|---|---|
| Compose stack, Caddy, env template | Done |
| Data Table definitions + seeds + sync script | Done |
| Shared Code-node library (keys, URL canonicalization, normalizers, prefilter, parsers, Discord verify/message, schema validation) | Done, unit-tested |
| Workflows 00, 01, 10, 11, 12, 16, 20, 25, 30, 40, 50, 60, 90 | Generated; Code nodes tested with a mocked runtime; import tested on n8n 2.50 (see PR) |
| Freelancer.com bid submission | In `60-execute-action`, dry run by default |
| Freelancer.com / Upwork / Fiverr **search adapters** (13–15) | Not yet built (Phases 2–4) |
| Upwork / Fiverr submission | Blocked in Guard until API access is approved |
| Snooze re-post, `/source`, `/status`, status-email → posting linking, API status polling (61) | Not yet built |
| Microsoft 365 / IMAP variants of `20-email-ingest` | Not yet built (swap the trigger node) |
| Ashby, Workable, company RSS and webhook adapters | Not yet built (Phase 4) |
| Lead research ([11](11-lead-research.md)): workflows 70–77, 10 tables, `/research`, `/leads`, `/lead …`, `/outreach draft`, `/system pause` | Generated and unit-tested; Gemini Deep Research not yet run against a real Google Cloud project |
| Lead research phases 4–6: `.mmd` model from an approved brief, outreach delivery connector, learning loop | Not yet built (`/outreach send` is disabled and has no send node) |

## Open questions for the owner

1. Content of the AppWithAI capability profile (`config/appwithai-profile.md`): modules, exclusions, price guidance, AppWithAI URL.
2. Score threshold (default 65) and minimum budgets/hourly rate per currency.
3. Discord approver user IDs and guild/channel IDs.
4. Alert mailbox provider (Gmail vs Microsoft 365 vs IMAP) and address.
5. Initial curated company list for Greenhouse / Lever.
6. Which OpenAI model tier is good enough (default `openai/gpt-5.6-luna`; a larger tier if the schema-retry rate is high), and the monthly OpenAI spend limit.
7. Whether Upwork/Freelancer accounts already meet API eligibility.
8. Lead research: Google Cloud project for Vertex AI, monthly research budget, Discord owner vs reviewer IDs, and whether Google Cloud egress is acceptable (doc 11).
