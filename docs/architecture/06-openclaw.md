# 06 — OpenClaw integration

OpenClaw is the agent that **judges** and **writes**. n8n remains the orchestrator and the only component that holds platform credentials or writes Data Tables.

## Runtime: real OpenClaw gateway + OpenAI (or an optional local model)

OpenClaw is the open-source OpenClaw gateway (`ghcr.io/openclaw/openclaw`), running on-premises in the compose stack. Its LLM is **OpenAI** by default (`OPENCLAW_MODEL=openai/gpt-5.6-luna`, key in `OPENAI_API_KEY`), called by the gateway's bundled `openai` provider on the API-key route (`agentRuntime: openclaw`, never the Codex subscription harness). Posting text, profile and proposals are therefore sent to OpenAI. To keep them on the host instead, start the optional **Ollama** profile (`docker compose --profile local-llm up -d`) and set `OPENCLAW_MODEL=ollama/<OLLAMA_MODEL>`.

```mermaid
flowchart LR
  N[n8n worker] -- "POST /v1/chat/completions<br/>Bearer OPENCLAW_GATEWAY_TOKEN<br/>model: openclaw/jobs" --> O[OpenClaw gateway :18789]
  O -- "HTTPS, OPENAI_API_KEY" --> A[OpenAI API<br/>default]
  O -. "profile local-llm" .-> L[Ollama :11434<br/>open-weight model]
```

Config is in `openclaw/openclaw.json5`. It is mounted read-only (`OPENCLAW_CONFIG_READONLY=1`), and secrets come from `${VAR}` substitution:

| Setting | Value | Why |
|---|---|---|
| `gateway.bind` / `port` | `lan` / `18789` | Listens on the compose network only. No published port and no Caddy route |
| `gateway.auth` | `mode: token`, `${OPENCLAW_GATEWAY_TOKEN}` | Required for non-loopback binds. The token is a **full operator credential**: keep it private |
| `gateway.http.endpoints.chatCompletions.enabled` | `true` | The OpenAI-compatible endpoint is off by default |
| `agents.defaults.model.primary` | `${OPENCLAW_MODEL}` | `openai/gpt-5.6-luna` (default; `openai/gpt-5.5` if the API organization lacks GPT-5.6) or `ollama/<model>` |
| `agents.defaults.models["openai/*"]` | `agentRuntime: { id: "openclaw" }` | Plain API-key billing on the OpenClaw runtime |
| `models.providers.ollama` | `baseUrl: ${OLLAMA_BASE_URL}`, `api: ollama` | Only used with the `local-llm` profile. Native Ollama API (not `/v1`) |
| `agents.entries.jobs` | `skills: []`, every tool group denied | A pure text-in/JSON-out agent: it cannot read files, browse, run commands or message anyone |

## Interfaces

OpenClaw has **no task-specific endpoints**. Each task is one stateless chat turn against the `jobs` agent. Requests carry no `user` field, so every call gets a fresh session. n8n builds the request in a Code node with `buildChatRequest()` from `n8n/code/openclaw-chat.js`:

- **system message**: the versioned prompt (front-matter stripped), the response JSON schema, the AppWithAI profile (for evaluate and generate), and "reply with one JSON object".
- **user message**: the task input as JSON (untrusted posting or email data), plus `previous_errors` on a retry.

`parseChatResponse()` reads `choices[0].message.content`, strips `<think>` blocks and code fences, and parses the JSON object.

```mermaid
sequenceDiagram
  participant N as n8n worker
  participant O as OpenClaw (jobs agent)
  N->>O: chat: evaluate.md + evaluation schema + profile / {posting}
  O-->>N: evaluation JSON (schema-validated by n8n)
  N->>O: chat: generate_package.md + package schema + profile / {posting, evaluation, appwithai_url}
  O-->>N: package JSON (+ optional mmd)
  N->>O: chat: extract_from_email.md + extraction schema / {sender_domain, subject, text, html_excerpt}
  O-->>N: {classification, jobs[], confidence}
```

| Task | n8n node (workflow) | User-message input | Response schema | Prompt |
|---|---|---|---|---|
| evaluate | `OpenClaw evaluate` (40) | `{posting, previous_errors?}` | `openclaw/schemas/evaluation.schema.json` | `openclaw/prompts/evaluate.md` |
| generate_package | `OpenClaw generate package` (40) | `{posting, evaluation, appwithai_url}` | `openclaw/schemas/package.schema.json` | `openclaw/prompts/generate_package.md` |
| extract_from_email | `OpenClaw extract` (20) | `{sender_domain, subject, text, html_excerpt}` | `openclaw/schemas/email-extraction.schema.json` | `openclaw/prompts/extract_from_email.md` |

Transport: an n8n *HTTP Request* node calls `{openclaw_base_url}/v1/chat/completions`. `openclaw_base_url` is a `settings` row, default `http://openclaw:18789`. The call uses the n8n **Header Auth** credential "OpenClaw API" (`Authorization: Bearer …`), which `n8n-bootstrap` creates from `.env`. Timeouts: 300 s for evaluate and extract, 600 s for package generation, because a local CPU model is slow.

Prompts, schemas and the profile are **compiled into the workflows** by `scripts/build-workflows.mjs`. After you edit them, run `docker compose run --rm n8n-bootstrap`, which rebuilds and re-syncs.

## Validation in n8n

Every OpenClaw reply is parsed (`parseChatResponse`) and validated in a Code node against the JSON schema (required keys, enums, numeric ranges). On failure: one retry with the validation errors added to the user message as `previous_errors`; then `status=error`. Small local models fail validation more often; use a larger `OLLAMA_MODEL` if the retry rate is high.

## AppWithAI capability profile

`config/appwithai-profile.md` is one versioned document (front-matter `version:`). It describes modules, typical use cases, the delivery model, pricing guidance and **exclusions** (for example pure graphic design, native games, hardware). It is embedded into the system message of evaluate and generate_package calls at build time, so the deployed workflows always use the profile version they were built from. The prompt version is recorded in `evaluations.prompt_version`.

## Scoring rubric (in `evaluate.md`)

| Dimension | Weight |
|---|---|
| Problem is a business application (forms, data, workflows, roles, reports) | 35 |
| Requirements map to AppWithAI modules without heavy custom code | 25 |
| Budget / rate viable | 15 |
| Clarity and completeness of requirements | 10 |
| Client/engagement quality signals | 10 |
| Timeline feasible | 5 |

`fit_band`: ≥ 80 strong · 65–79 possible · 40–64 weak · < 40 reject.

## Guardrails

- Never invent client facts; unknowns are listed under `assumptions`.
- Budget and timeline in proposals are labelled as estimates.
- The `.mmd` model and demo link are only mentioned if `model_mmd` is non-empty / a demo URL was actually produced.
- Proposals must not claim prior work with the client or false credentials.
- Attribution text from the posting (`attribution`) must be preserved where required.
- No credentials or personal contact details are sent to OpenClaw beyond what is in the posting itself.

## MCP connectors (optional, phase 4)

The `jobs` agent has no tools on purpose. Ad-hoc research ("find Laravel ERP contracts in EU timezones") would use a **separate** OpenClaw agent with only the Himalayas and Jobicy MCP servers allowed, driven by an operator from the OpenClaw Control UI (through an SSH tunnel, never public). That agent does **not** write to Data Tables. It posts findings to `/webhook/intake` with the "Intake Webhook (Header Auth)" credential, so they pass the same dedupe and prefilter as everything else.
