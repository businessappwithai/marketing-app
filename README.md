# marketing-app

Marketing application with **n8n** and **OpenClaw**. It finds freelance projects and job postings from about 50 sources, scores how well **AppWithAI** fits each one, writes a solution package and proposal, and routes everything through **Discord** for human approval.

```
Sources ─► Adapter ─► Normalize ─► Dedupe ─► Prefilter ─► OpenClaw evaluate ─► Package ─► Discord review ─► Submit (API) │ Open link
```

- **Full API**: Upwork, Freelancer.com and Fiverr (each once its API access is approved). Submissions happen only after a two-step Discord approval.
- **Discovery**: Himalayas, Jobicy, Remote OK, Remotive, We Work Remotely, Greenhouse, Lever (Ashby and Workable later).
- **Alert**: a dedicated mailbox for LinkedIn, Naukri, Indeed, Guru, PeoplePerHour and the other sites without an API.

The system does no scraping, uses no cookies or account passwords, and solves no CAPTCHAs. Credentials live only in n8n's encrypted credential store.

## Architecture

Start with [docs/architecture/00-overview.md](docs/architecture/00-overview.md).

| Doc | |
|---|---|
| [01 Integration tiers](docs/architecture/01-integration-tiers.md) | Tiers, adapter contract, write-action guard |
| [02 Source catalog](docs/architecture/02-source-catalog.md) | Every site: mechanism, credential, phase, terms |
| [03 Data model](docs/architecture/03-data-model.md) | n8n Data Tables, keys, retention |
| [04 Pipeline](docs/architecture/04-pipeline.md) | Stage-by-stage flow |
| [05 Email ingestion](docs/architecture/05-email-ingestion.md) | Alert mailbox, routing, parsers |
| [06 OpenClaw](docs/architecture/06-openclaw.md) | Evaluate / generate / extract contracts |
| [07 Discord approval](docs/architecture/07-discord-approval.md) | Review UX, approval state machine |
| [08 Security](docs/architecture/08-security-credentials.md) | Credential rules, threat model |
| [09 Deployment & ops](docs/architecture/09-deployment-ops.md) | Compose, env, backups, monitoring |
| [10 Roadmap](docs/architecture/10-roadmap.md) | Phases, scaffold status, open questions |
| [11 Lead research](docs/architecture/11-lead-research.md) | Outbound lead research: Gemini Deep Research campaigns, evidence-backed leads, briefs (workflows 70–77) |

## Repository layout

```
docker-compose.yml, .env.example, caddy/    Self-hosted stack (n8n 2.50 queue mode, Postgres, Redis, OpenClaw, Caddy; optional Ollama)
openclaw/openclaw.json5                     OpenClaw gateway config (chat-completions endpoint, tool-less `jobs` agent, OpenAI or local model)
config/data-tables.json, config/seed/       Data Table definitions and seed rows (sources, filters, routes, settings)
config/appwithai-profile.md                 AppWithAI capability profile sent to OpenClaw (fill in the TODOs)
openclaw/prompts, openclaw/schemas          OpenClaw prompts and strict JSON response schemas
n8n/code/                                   Shared Code-node library (plain JS, unit-tested)
n8n/workflows/                              GENERATED importable workflows. Do not edit by hand
scripts/build-workflows.mjs                 Workflow definitions → n8n/workflows/*.json
scripts/n8n-bootstrap.mjs                   One-shot compose service: owner, OpenClaw credential, then n8n-sync
scripts/n8n-sync.mjs                        Create tables + seeds, import workflows, link IDs (n8n public API)
scripts/workflows/research.mjs              Lead-research workflows 70–77 (doc 11)
config/discord-commands.json                Slash-command definitions; register with scripts/register-discord-commands.mjs
scripts/validate-workflows.mjs, check-*.    CI checks
```

## Development

```bash
npm test                 # shared library + generated Code nodes executed against a mocked n8n runtime
npm run build:workflows  # regenerate n8n/workflows after changing n8n/code or scripts/build-workflows.mjs
npm run check            # tests + workflow validation + secret scan
node scripts/check-docs.mjs
```

There are no npm dependencies. Node 20 or later is enough.

## Deploying

**One command on a fresh Ubuntu/Debian server** (4 GB RAM, 2 vCPU, 20–25 GB disk; a DNS name pointing at it; ports 80/443 open). Run it from your own machine:

```bash
ssh root@SERVER 'DOMAIN=jobs.example.com ACME_EMAIL=you@example.com bash -s' < scripts/deploy.sh
# as a sudo user:
ssh you@SERVER 'sudo SSH_CLIENT="$SSH_CLIENT" DOMAIN=jobs.example.com ACME_EMAIL=you@example.com bash -s' < scripts/deploy.sh
```

[`scripts/deploy.sh`](scripts/deploy.sh) installs Docker from Docker's apt repository, clones this repo to `/opt/appwithai-jobs`, generates every secret on the server (`.env` and `/root/appwithai-credentials.txt`, both mode 600), allows only your SSH source IP to open the editor, starts the stack and waits for the bootstrap. Re-run the same command to update; the existing `.env` is kept. Afterwards add `OPENAI_API_KEY` to the server's `.env` yourself and continue with step 4 below.

**Manual steps** (what the script automates):

1. `cp .env.example .env`, then fill it in (`openssl rand -hex 32` for the keys). Put your OpenAI project key in `OPENAI_API_KEY` (server `.env` only; set a spend limit) and choose `OPENCLAW_MODEL`. See [runtime size](docs/architecture/09-deployment-ops.md#runtime-size).
   `openclaw/openclaw.json5` must be readable by uid 1000 (the gateway's user): `chmod 644 openclaw/openclaw.json5` if your checkout made it private.
2. `docker compose up -d` starts **everything**: Postgres, Redis, n8n plus workers, Caddy, the OpenClaw gateway, and the one-shot `n8n-bootstrap`. Bootstrap creates the n8n owner from `.env`, stores the `OpenClaw API` credential, creates the Data Tables and seeds, and imports all workflows. Watch it with `docker compose logs -f n8n-bootstrap`. For a local model instead of OpenAI: `docker compose --profile local-llm up -d` with `OPENCLAW_MODEL=ollama/<OLLAMA_MODEL>`.
3. Re-run the bootstrap whenever you change prompts, schemas, the profile or the workflows: `docker compose run --rm n8n-bootstrap`.
4. In the n8n UI, create the remaining **credentials** (by these exact names), then open each workflow once and select them:

   | Credential name | Type | Used by |
   |---|---|---|
   | `OpenClaw API` | Header Auth (`Authorization: Bearer <OPENCLAW_GATEWAY_TOKEN>`), **created automatically** | 20, 40, 74, 75, 76 |
   | `Discord Bot (Authorization: Bot …)` | Header Auth (`Authorization: Bot <token>`) | 00, 01, 20, 40, 60, 90 |
   | `Job Alerts Mailbox (Gmail OAuth2)` | Gmail OAuth2 (dedicated mailbox) | 20 |
   | `Intake Webhook (Header Auth)` | Header Auth (any header name + random secret) | 25 |
   | `Freelancer.com OAuth2` | OAuth2 API | 60 (Phase 2) |
   | `Upwork OAuth2` | OAuth2 API | Phase 3 |
   | `Google Vertex AI (Service Account)` | Google Service Account API, scope `https://www.googleapis.com/auth/cloud-platform` (Vertex AI user role on the research project) | 72, 73 (lead research) |
   | `Research Command Webhook (Header Auth)` | Header Auth (any header name + random secret); only if OpenClaw should propose research | 70 |

5. Fill in the `settings` Data Table. Replace every `REPLACE_…` value: Discord channel IDs, approver IDs, application public key, Gmail label ID and Freelancer bidder ID. For lead research also set `discord_owner_ids`, `discord_guild_ids`, `discord_command_channel_ids`, `discord_channel_leads` and `research_gcp_project`, and review the budget rows (`research_*_usd`). Research commands are refused until the server/channel allowlists are filled.
6. Discord developer portal: set **Interactions Endpoint URL** to `https://<host>/webhook/discord/interactions` and register the slash commands from `config/discord-commands.json`: `DISCORD_APP_ID=… DISCORD_GUILD_ID=… DISCORD_BOT_TOKEN=… node scripts/register-discord-commands.mjs` (run it on your own machine; the token is used for that call only).
7. Run `docker compose run --rm n8n-bootstrap` once more so the error handler is published and linked, then publish the workflows. Then set `enabled = true` on sources in the `sources` Data Table one at a time, starting with `himalayas`.
8. Submissions stay **dry runs** until `settings.dry_run_submissions = false` *and* `sources.allow_submit = true` for that source.

Never paste credentials into Discord, chat, issues or this repository.
