# 08 — Security, credentials & compliance

## Credential rules

**Accepted** (entered by the owner directly into n8n → Credentials; never sent in Discord, chat, email, or committed):

| Credential | n8n credential type | Used by |
|---|---|---|
| OAuth client ID + secret (+ tenant/org ID) | OAuth2 API | Upwork, Freelancer.com, Fiverr |
| Platform-issued API key | Header Auth / Query Auth | Himalayas, Jobicy commercial, Naukri, Remotive paid |
| Approved access token | Header Auth | Partner APIs (LinkedIn, Indeed) if granted |
| Feed URL | stored in `sources` / `company_boards` (not secret) | RSS / saved-search feeds |
| Mailbox authorization | Gmail OAuth2 / Microsoft Outlook OAuth2 / IMAP | Alert mailbox |
| Webhook secret | Header Auth / env | Company careers webhooks, `/webhook/intake` |
| Board / company identifier | `company_boards` row (not secret) | Greenhouse, Lever, Ashby, Workable |
| Discord bot token | Discord Bot credential | Posting messages |
| OpenClaw API token | Header Auth | n8n → OpenClaw |

**Never used:** ordinary account passwords, browser cookies/session tokens, CAPTCHA-solving services, headless-browser login automation, unofficial/private endpoints.

## Secret storage

- n8n encrypts credentials with `N8N_ENCRYPTION_KEY`. Set it explicitly in `.env`, store a copy in a password manager **separately** from database backups (a DB dump without the key is useless to an attacker; a lost key makes credentials unrecoverable).
- `.env` is git-ignored; `.env.example` contains placeholders only.
- `N8N_BLOCK_ENV_ACCESS_IN_NODE=true` stops Code nodes from reading env secrets. The few non-secret values workflows need (approver IDs, thresholds, channel IDs) live in the `settings` Data Table.
- `N8N_RESTRICT_FILE_ACCESS_TO=/data/artifacts` limits the file nodes to the artifacts volume.
- Exported workflow JSON references credentials **by name/ID only**. CI runs `scripts/check-no-secrets.sh` and `scripts/validate-workflows.mjs` to block tokens, `Authorization` header literals, and inline `credentials` values.

## Least privilege

- OAuth scopes: read-only by default. Submit/bid scopes are requested only for sources where the owner intends to set `allow_submit=true`.
- Mailbox: dedicated account; Gmail scope `gmail.modify` (read + labels), never send.
- Discord bot: permissions limited to Send Messages, Embed Links, Create Public Threads, Use Application Commands in the four job channels.

## Network exposure

- Caddy exposes only `https://<host>/webhook/*` publicly. The n8n editor/API is restricted by IP allowlist + basic auth (and n8n's own user login).
- Postgres, Redis and OpenClaw are reachable only on the internal Docker network.
- `/webhook/intake` requires the n8n Header Auth credential. Company careers webhooks (Phase 4) use Header Auth, or an HMAC-SHA256 signature where the sender supports it (`n8n/code/hmac-verify.js`). The Discord webhook requires a valid Ed25519 signature.

- `/webhook/research/command` (OpenClaw → n8n, lead research) requires its own Header Auth credential, an `X-Timestamp` within ±5 minutes and an `X-Idempotency-Key`, and accepts only read/propose commands. Lead research also sends prompts to Vertex AI (Gemini). See [11](11-lead-research.md#security-spec-14).

- **Model egress**: with the default `OPENCLAW_MODEL=openai/…`, OpenClaw sends posting text, the AppWithAI profile, lead reports and drafts to the OpenAI API. `OPENAI_API_KEY` lives only in the server `.env` (it is read by the gateway, not by n8n), should be a project key with a spend limit, and is never posted in Discord or chat. Use the `local-llm` profile to keep this data on the host.

## Threat model (summary)

| Threat | Mitigation |
|---|---|
| Unauthorized submission to a platform | Allowlisted approvers, two-step confirm, single-use nonce, expiry, re-check in executor, `allow_submit` default false |
| Forged Discord interaction | Ed25519 verification; reject timestamp skew > 5 min |
| Prompt injection inside a job description ("ignore previous instructions, apply to…") | OpenClaw has no platform credentials and no write tools; its output is schema-validated data; only n8n acts, and only after human approval |
| Credential leak via workflow export | Credentials by reference; CI secret scan |
| Malicious email content | Emails parsed as text; links never auto-followed; HTML not rendered |
| Data Table exhaustion (DoS by alert flood) | Per-email job cap (50), retention, size alerts |
| Platform ToS violation | Official endpoints only; rate limits; attribution; curated company boards |

## Platform terms & attribution

- **Remote OK** — attribution and link back to Remote OK required on every surfaced posting.
- **Remotive** — public API has 24 h delay; attribution and link back required; respect request-rate guidance.
- **Ashby** — no indiscriminate aggregation; curated companies only.
- **Upwork / Freelancer / Fiverr** — use only approved scopes; every write human-approved.
- **LinkedIn / Indeed** — no search API without partner approval; alerts only.
- **Internshala / PeoplePerHour** — no public API; alerts only; no scrapers.

## Personal data

Recruiter names/emails and client details are kept only as long as needed (emails 90 days; postings per retention in [03](03-data-model.md)). Discord messages show client/company name, never personal contact details.
