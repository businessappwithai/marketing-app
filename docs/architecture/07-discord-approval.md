# 07 — Discord review & approval

Discord is the only place a human decides what happens to a posting. No credentials ever appear in Discord.

## Channels

| Channel | Content |
|---|---|
| `#job-feed` | Every `strong`/`possible` posting (compact embed, no buttons) |
| `#job-review` | Postings with a generated package, awaiting a decision (buttons) |
| `#job-actions` | Executed actions and their results |
| `#job-ops` | Errors, auto-disabled sources, parser failures, low-confidence extractions, storage warnings |

Each reviewed posting gets a **thread** under its `#job-review` message; status updates from email/API polling are posted there.

## Review message

```
[Strong · 86] Build an ERP-style inventory & approvals portal          (Freelancer.com)
Client: Acme Ltd · Budget: $3,000–5,000 fixed · Remote · posted 2h ago
Why: Multi-role approval workflow, inventory forms, dashboards — maps to AppWithAI
     forms + workflows + reports; clear scope; viable budget.
Risks: Integration with legacy SAP unclear.
Package: <link to package.md>   Posting: <official URL>
[Approve & Submit] [Open link / Mark applied] [Regenerate] [Reject] [Snooze 24h]
```

- **Approve & Submit** is rendered only when the source tier is Full API **and** `sources.allow_submit = true`.
- Attribution line is appended for Remote OK / Remotive postings.

## Interactions endpoint — `50-discord-interactions`

```mermaid
sequenceDiagram
  participant U as Approver
  participant D as Discord
  participant C as Caddy
  participant N as n8n webhook
  participant DT as Data Tables
  U->>D: clicks "Approve & Submit"
  D->>C: POST /webhook/discord/interactions (signed)
  C->>N: forward
  N->>N: verify Ed25519 (X-Signature-Ed25519, X-Signature-Timestamp)
  alt invalid signature
    N-->>D: 401
  else PING (type 1)
    N-->>D: {type: 1}
  else component (type 3)
    N->>N: user.id ∈ DISCORD_APPROVER_IDS ?
    N->>DT: get approval by approval_id, check nonce, status=pending, not expired
    N-->>D: type 4 ephemeral confirm modal (preview proposal text) [Confirm submit]
    U->>D: Confirm
    D->>N: second interaction (same approval_id + nonce)
    N->>DT: approval.status = approved (decided_by, decided_at)
    N->>N: Execute Workflow 60-execute-action
    N-->>D: update message (buttons disabled, outcome shown)
  end
```

- Discord requires a response within **3 s**: the webhook responds immediately (`type 4` or `type 6` deferred update) and continues asynchronously.
- Signature verification uses `n8n/code/discord-verify.js` (Node `crypto` Ed25519 with the application public key; `NODE_FUNCTION_ALLOW_BUILTIN=crypto`). The webhook keeps the raw body (`rawBody: true`), so the signature is checked over the exact bytes Discord sent. The public key is not secret; it is kept in the `settings` Data Table (`discord_public_key`).
- `custom_id` format: `act:{action}:{approval_id}:{nonce}` (≤ 100 chars).
- Submissions are a **two-step** confirm: the first click shows the exact proposal text that will be sent; only the confirm click executes.

Lead-research slash commands and buttons (`approve_research`, `approve_lead`, `more_research`, `approve_brief`, `approve_outreach` and their rejects) pass the same verification here and are routed to `70-research-commands`. See [11 Lead research](11-lead-research.md#discord-commands-spec-10).

## Approval state machine

```mermaid
stateDiagram-v2
  [*] --> pending: package posted
  pending --> approved: Approve (+ confirm)
  pending --> rejected: Reject
  pending --> pending: Snooze (snooze_until set, re-post later)
  pending --> expired: 72 h elapsed / newer proposal version
  approved --> executed: action succeeded
  approved --> failed: action failed (retryable from #job-actions)
  failed --> approved: Retry (same approval, new nonce)
```

## Authorization rules

1. Only Discord user IDs in `settings.discord_approver_ids` can act; everyone else gets an ephemeral "not authorized".
2. Each approval authorizes **one action on one proposal version**.
3. Nonce is single-use: consumed on confirm.
4. Approvals expire after `settings.approval_ttl_hours` (default 72).
5. `60-execute-action` re-checks everything (defence in depth) — it never trusts the caller.

## Slash commands

| Command | Effect |
|---|---|
| `/addjob url:<url> title:<text> notes:<text>` | Manual intake → `30-normalize-dedupe` (implemented) |
| `/source enable\|disable <source_id>` | Toggle `sources.enabled` (approvers only). Planned |
| `/status` | Last run per source, error counts, Data Table usage. Planned |

Slash commands must be registered once with Discord's application commands API. That is a one-off manual step, described in the README.
