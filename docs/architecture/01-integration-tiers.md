# 01 — Integration tiers & adapter contract

## Tiers

| Tier | What the system can do | Mechanism | External writes |
|---|---|---|---|
| **Full API** | Search, read full details, track bid/proposal/contract status, submit after approval | OAuth2 via n8n *HTTP Request* node with an n8n OAuth2 credential | Only after Discord approval; idempotent; logged in `actions_log` |
| **Discovery** | Search and read postings, detect expiry | Official REST / JSON / RSS / MCP, polled on schedule | None — user applies through the official link |
| **Alert** | Parse saved-search alerts, invitations, recruiter mails, forwarded links | Gmail Trigger / Microsoft Outlook Trigger / IMAP Email Trigger + parser | None |

A source can be upgraded (e.g. LinkedIn from Alert → Full API once partner access exists) by adding a new adapter and switching the `sources.mechanism` row; nothing downstream changes.

```mermaid
flowchart TB
  subgraph FullAPI[Full API]
    U[Upwork] & F[Freelancer.com] & FV[Fiverr]
  end
  subgraph Discovery
    H[Himalayas] & J[Jobicy] & R[Remote OK] & RM[Remotive] & W[We Work Remotely]
    GH[Greenhouse] & LV[Lever] & AS[Ashby] & WK[Workable] & RSS[Company RSS/webhook]
  end
  subgraph Alert
    M[(Alert mailbox)]
  end
  FullAPI --> ADP[Adapter contract]
  Discovery --> ADP
  Alert --> EP[Email parser] --> ADP
  ADP --> NORM[Normalizer] --> PIPE[Shared pipeline]
```

## Adapter contract

Every source is implemented as an **adapter sub-workflow** invoked by the dispatcher through n8n's *Execute Workflow* node. All adapters share one input and output shape so that the dispatcher and the pipeline never need source-specific logic.

**Input**

```json
{ "source_id": "himalayas", "run_id": "run_2026-12-17T10:00:00Z_himalayas", "cursor": "2026-12-17T09:00:00Z", "board": null }
```

`board` is set for company-board adapters (`{platform, identifier, company_name}` from `company_boards`).

**Output**: exactly one n8n item that carries all raw postings. A single item keeps the dispatcher loop simple, and `30-normalize-dedupe` accepts the same shape from email ingest and intake.

```json
{
  "kind": "adapter_result",
  "source_id": "himalayas",
  "next_cursor": "2026-12-17T10:00:00Z",
  "fetched": 42,
  "errors": 0,
  "raw_postings": [
    {
      "kind": "raw_posting",
      "source_id": "himalayas",
      "external_id": "https://himalayas.app/companies/acme/jobs/senior-laravel-developer",
      "url": "https://himalayas.app/companies/acme/jobs/senior-laravel-developer",
      "raw_payload": "{...original JSON as string...}",
      "fetched_at": "2026-12-17T10:00:03Z"
    }
  ]
}
```

Implemented adapters: `10-adapter-himalayas` (the reference, with pagination and a cursor), `11-adapter-greenhouse`, `12-adapter-lever` and `16-adapter-feeds` (Remote OK, Remotive, Jobicy, We Work Remotely). Adapters for Freelancer.com, Upwork and Fiverr are added in Phases 2–4 ([10](10-roadmap.md)).

Rules for adapters:

1. **Official endpoints only.** No HTML scraping of pages that lack an API/feed, no cookies.
2. **Credentials by reference.** HTTP Request nodes select an n8n credential; no keys in URLs, headers or Code nodes.
3. **Pagination + cursor.** Stop at the cursor (last successful poll) or a page cap (default 5 pages) to protect rate limits.
4. **Back-off.** On HTTP 429/503 honour `Retry-After`; node-level *Retry On Fail* = 3, wait 5 s, then fail into the error workflow.
5. **No side effects.** Adapters never write Data Tables; the normalize/dedupe workflow does.

## Normalizer contract

Each source has a pure function `normalize(raw) → Posting` in `n8n/code/normalize/<source>.js` (unit-tested in plain Node, pasted into the *Code* node of `30-normalize-dedupe`). See [03](03-data-model.md) for the `Posting` shape.

## Write-action guard (Full API only)

An external write (bid, proposal, application) executes only if **all** of the following hold:

1. `sources.allow_submit = true` for that source (default `false` for every source).
2. An `approvals` row exists with `status = approved`, `action = submit`, unexpired, matching `posting_key` and `proposal_id`.
3. No successful `actions_log` row exists for that `approval_id` (idempotency).
4. The approver's Discord user ID is in the `discord_approver_ids` allowlist (the `settings` Data Table).
5. The proposal text exists and belongs to the same posting. For bids, a bid amount and period are present.

These checks are implemented in the **Guard** node of `60-execute-action` and unit-tested in `n8n/code/test/workflows.test.js`. Submissions are **dry runs** until `settings.dry_run_submissions` is set to `false`.

See [07](07-discord-approval.md) for the state machine.
