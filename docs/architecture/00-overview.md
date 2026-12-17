# 00 — Overview

## Context

AppWithAI needs a steady, compliant stream of freelance projects, contract roles and job postings that the platform can realistically solve. Today that means manually checking dozens of marketplaces, job boards, company career pages and inboxes.

This system connects those sources to a **single controlled pipeline**:

1. **n8n** collects postings through official APIs, feeds, MCP connectors and alert emails.
2. Postings are normalized into one canonical shape, deduplicated and pre-filtered.
3. **OpenClaw** evaluates how well AppWithAI fits each posting and, for good fits, generates a complete solution package and proposal.
4. **Discord** is the human-in-the-loop control surface: nothing is ever submitted to any platform without an explicit approval there.

## Goals

- Broad coverage (~50 sources) through three integration tiers: **Full API**, **Discovery**, **Alert** ([01](01-integration-tiers.md)).
- One canonical posting model and one pipeline regardless of origin ([03](03-data-model.md), [04](04-pipeline.md)).
- High signal: deterministic prefilter before any LLM call; cross-source deduplication.
- Every external write is human-approved, idempotent and audited ([07](07-discord-approval.md)).
- Credentials only in n8n's encrypted credential store ([08](08-security-credentials.md)).
- Runs on a single self-hosted Docker Compose stack ([09](09-deployment-ops.md)).

## Non-goals

- No scraping of pages that lack an official API/feed, no browser automation, no session-cookie reuse, no CAPTCHA solving, no account-password automation.
- No automatic submission without approval — ever.
- No bulk harvesting of ATS customers (e.g. Ashby): only curated company boards.
- Not a CRM. Once a client conversation starts, it leaves this system (status is tracked, conversation is not).

## System diagram

```mermaid
flowchart LR
  subgraph Sources
    FA[Full API<br/>Upwork · Freelancer · Fiverr]
    DI[Discovery<br/>Himalayas · Jobicy · Remote OK<br/>Remotive · WWR · Greenhouse · Lever · Ashby]
    AL[Alert mailbox<br/>LinkedIn · Naukri · Indeed · Guru · PPH · …]
    MAN[Manual intake<br/>/addjob · forwarded link]
  end

  subgraph Stack["Docker Compose stack"]
    CADDY[Caddy TLS proxy]
    N8N[n8n main<br/>webhooks · schedules]
    W[n8n workers<br/>queue mode]
    REDIS[(Redis)]
    PG[(Postgres<br/>n8n DB + Data Tables)]
    VOL[(Artifacts volume)]
    OC[OpenClaw gateway<br/>jobs agent]
    LLM[OpenAI API<br/>or optional local Ollama]
  end

  DISCORD[Discord<br/>review & approval]

  FA & DI --> W
  AL --> N8N
  MAN --> CADDY --> N8N
  N8N <--> REDIS <--> W
  W <--> PG
  W --> VOL
  W <--> OC
  OC <--> LLM
  OC -. MCP .-> DI
  W --> DISCORD
  DISCORD -- interactions --> CADDY
  W -- approved submit --> FA
```

## End-to-end flow

`Sources → Adapter → Normalize → Dedupe → Prefilter → OpenClaw evaluate → Generate package → Discord review → Action (API submit | open official link) → Status tracking`

## Document map

| Doc | Purpose |
|---|---|
| [01 Integration tiers](01-integration-tiers.md) | Tier definitions and adapter contract |
| [02 Source catalog](02-source-catalog.md) | Every site, mechanism, credentials, phase |
| [03 Data model](03-data-model.md) | Canonical posting + Data Tables |
| [04 Pipeline](04-pipeline.md) | Stage-by-stage processing |
| [05 Email ingestion](05-email-ingestion.md) | Alert mailbox and parsers |
| [06 OpenClaw](06-openclaw.md) | Evaluation & generation contracts |
| [07 Discord approval](07-discord-approval.md) | Review UX and approval state machine |
| [08 Security & credentials](08-security-credentials.md) | Credential rules, threat model, compliance |
| [09 Deployment & ops](09-deployment-ops.md) | Compose topology, env, backups, monitoring |
| [10 Roadmap](10-roadmap.md) | Phases, exit criteria, open questions |
| [11 Lead research](11-lead-research.md) | Proposed: evidence-backed outbound lead discovery (Gemini Deep Research), draft |

## Glossary

| Term | Meaning |
|---|---|
| **Adapter** | n8n sub-workflow that fetches raw postings from one source |
| **RawPosting** | Source-specific payload + identifiers, before normalization |
| **Posting** | Canonical normalized record in the `postings` Data Table |
| **posting_key** | `sha256(source_id + "|" + external_id)` — identity within a source |
| **content_hash** | `sha256(normalized title|company|location)` — cross-source duplicate detection |
| **Package** | OpenClaw output: requirement summary, solution model, proposal |
| **Approval** | A Discord decision row that authorizes exactly one action on one posting |
