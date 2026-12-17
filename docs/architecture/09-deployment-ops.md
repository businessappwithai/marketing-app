# 09 — Deployment & operations

## Topology

```mermaid
flowchart LR
  internet((Internet)) -->|443| caddy
  subgraph host[Docker host — single VPS]
    caddy[caddy] -->|/webhook/*| n8n
    caddy -->|editor: IP allowlist + basic auth| n8n
    n8n[n8n main] --- redis[(redis)]
    worker1[n8n-worker] --- redis
    worker2[n8n-worker] --- redis
    n8n --- pg[(postgres)]
    worker1 --- pg
    worker2 --- pg
    worker1 --- oc[openclaw gateway]
    worker2 --- oc
    oc --- ol[ollama<br/>open-weight model]
    boot[n8n-bootstrap<br/>one-shot] -. REST + public API .-> n8n
    n8n --- vol[(artifacts)]
    worker1 --- vol
    worker2 --- vol
  end
```

Defined in [`docker-compose.yml`](../../docker-compose.yml). Sizing: see [Runtime size](#runtime-size) below. Pinned to **n8n 2.50.15**. The Data Table, workflow and API shapes used here were checked against that release's `n8n-nodes-base` and its public OpenAPI spec.

| Service | Image | Role |
|---|---|---|
| caddy | `caddy:2` | TLS (automatic HTTPS), routing, editor protection |
| n8n | `n8nio/n8n` (pinned via `N8N_VERSION`) | Editor, webhooks, schedules (`EXECUTIONS_MODE=queue`) |
| n8n-worker | same image, `command: worker` | Executes workflows; scale with `--scale n8n-worker=N` |
| postgres | `postgres:17` | n8n DB + Data Tables |
| redis | `redis:7` | Bull queue |
| n8n-bootstrap | `node:24-alpine`, one-shot | Owner account, "OpenClaw API" credential, Data Tables + seeds, workflow import (runs `scripts/n8n-bootstrap.mjs`) |
| ollama | `ollama/ollama` | Serves the local open-weight model (`OLLAMA_MODEL`) |
| ollama-pull | same image, one-shot | `ollama pull ${OLLAMA_MODEL}` into the `ollama_models` volume before OpenClaw starts |
| openclaw | `${OPENCLAW_IMAGE}` (open-source gateway) | `jobs` agent behind `/v1/chat/completions`. Internal only, config `openclaw/openclaw.json5` (read-only) |

Volumes: `pgdata`, `n8n_data`, `redis_data`, `caddy_data`, `artifacts` (mounted at `/data/artifacts` in n8n and the workers), `ollama_models`, `openclaw_state`.

Start order (enforced by `depends_on`): postgres + redis healthy → n8n healthy → workers + n8n-bootstrap. In parallel: ollama healthy → ollama-pull done → openclaw.

## Key environment variables

See [`.env.example`](../../.env.example). Essentials:

| Variable | Purpose |
|---|---|
| `N8N_ENCRYPTION_KEY` | Credential encryption — set once, back up separately |
| `N8N_HOST`, `WEBHOOK_URL` | Public base URL for webhooks (Discord, intake) |
| `EXECUTIONS_MODE=queue`, `QUEUE_BULL_REDIS_HOST` | Queue mode |
| `N8N_DATA_TABLES_MAX_SIZE_BYTES` | Data Tables cap (n8n 2.x default is 200 MB; set to 500 MB here) |
| `N8N_RESTRICT_FILE_ACCESS_TO=/data/artifacts` | n8n 2.x limits file nodes to `~/.n8n-files` by default |
| `N8N_DEFAULT_BINARY_DATA_MODE=database` | Binary data must be shared between main and workers in queue mode |
| `NODE_FUNCTION_ALLOW_BUILTIN=crypto` | Ed25519/HMAC/sha256 in Code nodes |
| `N8N_BLOCK_ENV_ACCESS_IN_NODE=true` | Code nodes can't read env |
| `EXECUTIONS_DATA_PRUNE=true`, `EXECUTIONS_DATA_MAX_AGE=168` | Keep execution history 7 days |
| `GENERIC_TIMEZONE` | Schedules |
| `N8N_ALLOWED_EDITOR_IPS`, `N8N_EDITOR_BASIC_AUTH_HASH` | Caddy editor protection |
| `N8N_OWNER_EMAIL`, `N8N_OWNER_PASSWORD` | n8n owner login, created on first start by n8n-bootstrap |
| `N8N_WORKER_REPLICAS` | Queue workers (default 1) |
| `OPENCLAW_GATEWAY_TOKEN` | OpenClaw gateway bearer token (full operator access, private network only) |
| `OLLAMA_MODEL` | Local model, e.g. `qwen3:4b` (default), `qwen3:1.7b`, `qwen3:8b` |

## Bootstrap

```bash
cp .env.example .env            # fill placeholders; generate keys with: openssl rand -hex 32
docker compose up -d            # starts everything; first start also downloads the model (~2.6 GB for qwen3:4b)
docker compose logs -f n8n-bootstrap
#   → creates the owner (first start), the "OpenClaw API" credential, Data Tables + seeds,
#     imports all workflows, wires sub-workflow/error-workflow IDs, fills sources.adapter_workflow_id.
#     It uses a temporary scoped API key that it deletes again. Safe to re-run:
docker compose run --rm n8n-bootstrap   # after editing prompts/schemas/profile/workflows, or after adding the Discord credential
# In n8n UI → Credentials: create the remaining credentials listed in README.md, open each workflow once and select them.
# Data Table `settings`: replace every REPLACE_… value.
# Publish workflows; enable sources one at a time: Data Table `sources` → enabled = true
```

## Runtime size

Measured idle on n8n 2.50.15 + Postgres 16 + OpenClaw 2026.12.14 (Node 24). The model figure is Ollama's typical resident size for a 4-bit quantised model.

| Service | RAM (idle → busy) | Notes |
|---|---|---|
| n8n main (+ task runner) | 0.6 → 0.9 GB | |
| n8n worker | 0.5 → 0.8 GB each | `N8N_WORKER_REPLICAS` |
| postgres | 0.15 → 0.3 GB | Data Tables are ~70 MB after seeding |
| redis, caddy | < 0.1 GB together | |
| openclaw gateway | 1.4 → 1.7 GB | main process + worker threads |
| ollama + `qwen3:1.7b` / `qwen3:4b` / `qwen3:8b` | ~2 / ~4 / ~6.5 GB | loaded while in use (`OLLAMA_KEEP_ALIVE=30m`) |
| **Total with `qwen3:4b`, 1 worker** | **≈ 7–8 GB** | 2–4 vCPU. A 4B model on CPU takes about 1–3 min per evaluation |

Disk (measured with `docker compose up` on Docker 29): images ≈ 15.3 GB (Ollama ≈ 8.7 GB, it bundles GPU libraries; OpenClaw ≈ 2.9 GB; n8n ≈ 1.9 GB; Postgres ≈ 0.7 GB; the rest < 0.5 GB) plus the model (1.4 GB for qwen3:1.7b, 2.6 GB for qwen3:4b) plus data, so about **25 GB minimum and 40 GB comfortable**.

Measured running (qwen3:1.7b loaded, one worker, idle): openclaw 1.44 GB · ollama 3.3 GB · n8n 0.52 GB · worker 0.34 GB · postgres 0.08 GB · redis + caddy 0.02 GB, ≈ 5.7 GB in total.

## Monitoring & error handling

- Every workflow sets **Error Workflow = `00-error-handler`**, which writes a `runs` error entry, increments `sources.error_count`, auto-disables at 5 consecutive failures, and posts to `#job-ops` (workflow, node, message, execution link — never payloads with PII).
- `01-dispatcher` posts a daily digest to `#job-ops`: fetched / new / duplicates / filtered / evaluated / reviewed / submitted per source.
- Health: `docker compose ps`; n8n `/healthz`; Caddy access logs.
- Alerts: Data Tables usage ≥ 70 %, any source disabled, OpenClaw error rate > 10 % in 1 h, queue backlog > 500.

## Backups

| What | How | Frequency | Retention |
|---|---|---|---|
| Postgres (n8n + Data Tables) | `pg_dump` via cron container or host cron → off-host storage | nightly | 14 days |
| Artifacts volume | tar + upload | nightly | 14 days |
| `N8N_ENCRYPTION_KEY` | password manager | once | forever |
| Workflows | exported JSON in git (`n8n/workflows/`) | on change | git history |

Restore drill once per phase: fresh host → restore DB + volume + key → verify credentials decrypt and a dispatcher run succeeds.

## Workflow source control

Workflows are **generated from code**: `scripts/build-workflows.mjs` writes `n8n/workflows/*.json`, pasting the tested `n8n/code/*.js` regions into the Code nodes.

1. Change `n8n/code/*.js` (with tests) or the workflow definitions in `scripts/build-workflows.mjs`.
2. `npm run build:workflows && npm run check`.
3. CI rejects stale generated files, Code-node drift, inline secrets and broken connections.
4. `node scripts/n8n-sync.mjs --workflows` updates the instance.

Small layout tweaks made in the editor are lost on the next sync. Port anything meaningful back into the builder.

## Upgrades

Pin `N8N_VERSION`; read release notes for Data Table / queue changes; test on a staging compose project (`docker compose -p jobs-staging`) with a DB restore before upgrading production.
