# 02 — Source catalog

Each row here has a matching row in `config/seed/sources.csv`. Every source starts `enabled=false` and `allow_submit=false`; the operator enables a source after attaching its credential in n8n.

Legend: **Tier** FA = Full API, DI = Discovery, AL = Alert · **Phase** see [10](10-roadmap.md).
Endpoints marked † must be re-confirmed against the provider's current documentation at implementation time; they change.

## 1. Freelance marketplaces

| Source | Tier | Mechanism / endpoint | n8n node | Poll | Credential (n8n type) | Capabilities | Phase | Notes |
|---|---|---|---|---|---|---|---|---|
| Upwork | FA | GraphQL `https://api.upwork.com/graphql` † | HTTP Request | 30 min | OAuth2 API (client ID, secret, tenant/org ID) | Job search, details, proposals, contracts; submit after approval | 3 | API key is reviewed; account must meet Upwork's eligibility (identity verification, good standing, history). Until approved, Upwork job-alert emails are parsed (AL). |
| Freelancer.com | FA | REST `https://www.freelancer.com/api/projects/0.1/projects/active/` ; bids `POST /api/projects/0.1/bids/` † | HTTP Request | 20 min | OAuth2 API | Project search, details, skills (jobs), bid monitoring, bid creation after approval | 2 | Every bid requires Discord approval. |
| Fiverr | FA (scope-dependent) | Fiverr Public REST API, OAuth 2.0 + PKCE † | HTTP Request | 60 min | OAuth2 API (PKCE) | Whatever approved scopes expose: seller/buyer, inbox, orders, briefs if granted | 4 | Credentials are not self-service; Fiverr must approve app and scopes. |
| Guru | AL | Saved-search notification emails | Mail trigger | push | Mailbox OAuth | Parse alert → posting → proposal → open link | 1 (generic) | |
| PeoplePerHour | AL | Saved-search emails | Mail trigger | push | Mailbox OAuth | Same | 1 (generic) | No confirmed public API; no unofficial endpoints or cookies. |
| Contra | AL | Opportunity notifications, copied URLs | Mail trigger / `/addjob` | push | Mailbox OAuth | Draft personalized proposal | 4 | |
| Toptal | AL | Forwarded opportunity emails (accepted talent account) | Mail trigger | push | Mailbox OAuth | Response recommendation | 4 | |
| Truelancer | AL | Notification emails | Mail trigger | push | Mailbox OAuth | Normalize + proposal | 4 | |
| Flexing It | AL | Consulting-project alerts | Mail trigger | push | Mailbox OAuth | Recommend AppWithAI solutions | 4 | |
| Topcoder | DI/AL | Permitted challenge feed if available †, else notification emails | HTTP Request / Mail trigger | 60 min | none / Mailbox OAuth | Score software challenges | 4 | Use only a feed Topcoder publishes for this purpose. |
| 99designs | AL | Notification emails | Mail trigger | push | Mailbox OAuth | Usually filtered (design-only) | 4 | Prefilter `design_only` exclusion applies. |
| Workana | AL | Saved-search alerts | Mail trigger | push | Mailbox OAuth | Project proposals | 4 | |
| Malt | AL | Project invitations | Mail trigger | push | Mailbox OAuth | Response drafts | 4 | |
| Twine | AL | Opportunity emails, copied briefs | Mail trigger / `/addjob` | push | Mailbox OAuth | Proposals | 4 | |
| Bark | AL | Lead notification emails | Mail trigger | push | Mailbox OAuth | Score lead, draft response | 4 | |

## 2. Remote-job boards (official feeds/APIs)

| Source | Tier | Endpoint | n8n node | Poll | Credential | Phase | Terms |
|---|---|---|---|---|---|---|---|
| Himalayas | DI | JSON API `https://himalayas.app/jobs/api` (+ search API with country, seniority, employment type, timezone) †; RSS; MCP | HTTP Request | 60 min | none (optional API key → Header Auth) | 1 | Also exposed to OpenClaw via MCP. |
| Jobicy | DI | `https://jobicy.com/api/v2/remote-jobs?count=50&tag=…` †; RSS; MCP | HTTP Request | 60 min | none (optional commercial key) | 1 | Commercial key can expose original apply URLs. |
| Remote OK | DI | `https://remoteok.com/api` | HTTP Request | 60 min | none | 1 | **Attribution + link back required**; first array element is a legal notice, skip it. |
| Remotive | DI | `https://remotive.com/api/remote-jobs?category=software-dev` | HTTP Request | 6 h | none (paid API optional) | 1 | Public API has **24 h delay**; attribution + link back required; low request rate. |
| We Work Remotely | DI | RSS `https://weworkremotely.com/remote-jobs.rss` and category feeds (programming, product, …) | RSS Read | 60 min | none | 1 | |
| Himalayas MCP | DI | MCP server | OpenClaw MCP | on demand | optional key | 1 | Ad-hoc search by OpenClaw; results re-enter via `/webhook/intake`. |
| Jobicy MCP | DI | MCP server | OpenClaw MCP | on demand | none | 1 | Same. |

## 3. Large job portals (restricted)

| Source | Tier | Practical integration | Phase | Notes |
|---|---|---|---|---|
| LinkedIn Jobs | AL (FA only with existing partner approval) | Job-alert emails; dedicated parser | 1 | Job Posting API is for ATS/job-distribution partners posting jobs, not search. |
| Indeed | AL (FA if partner) | Saved-search alerts; dedicated parser | 3 | Indeed APIs are partner/employer integrations. |
| Naukri | AL (FA with commercial key) | Job alerts; dedicated parser; commercial key from account manager if supplied | 1 | |
| Foundit | AL | Saved-search emails | 4 | |
| Glassdoor | AL | Job alerts; dedicated parser | 3 | |
| Wellfound | AL | Startup-job alerts, forwarded opportunities | 4 | |
| Internshala | AL | Email alerts only | 4 | No public API; no scrapers or session cookies. |
| Cutshort | AL | Matching-job notifications | 4 | |
| Instahyre | AL | Employer invitation emails | 4 | Classified as `invitation`. |
| Hirist | AL | Tech-job alerts | 4 | |
| iimjobs | AL | Management/consulting alerts | 4 | |
| Shine | AL | Saved-search alerts | 4 | |
| TimesJobs | AL | Job-alert emails | 4 | |
| FlexJobs | AL | Subscription alerts | 4 | |
| Dice | AL | Tech-job alerts | 4 | |
| ZipRecruiter | AL | Matching-job emails | 4 | |

Alert sources without a dedicated parser use the **OpenClaw extraction fallback** ([05](05-email-ingestion.md)), so they work from Phase 1 at lower confidence; a dedicated parser is added when volume justifies it.

## 4. Company career sites

| Platform | Tier | Endpoint | Identifier | Credential | Phase |
|---|---|---|---|---|---|
| Greenhouse | DI | `GET https://boards-api.greenhouse.io/v1/boards/{board_token}/jobs?content=true` | board token | none for published GETs (application submission needs separate authorization; not used) | 1 |
| Lever | DI | `GET https://api.lever.co/v0/postings/{site}?mode=json` | site name | none for published postings | 1 |
| Ashby | DI | `GET https://api.ashbyhq.com/posting-api/job-board/{org}?includeCompensation=true` † | organization name | none for public board | 4 |
| Workable | DI | Public account widget/careers API † ; authenticated API for own account | subdomain | access token only for private operations | 4 |
| Company RSS/Atom | DI | Feed URL | URL | none | 4 |
| Company careers webhook | DI | `POST /webhook/company-careers/{board_id}` with HMAC-SHA256 signature | board_id | webhook secret (Header Auth credential) | 4 |
| Custom careers API | DI | Documented company API | per company | API key / OAuth2 | 4 |
| Email-only careers | AL | Recruiter / ATS emails | mailbox | Mailbox OAuth | 1 |

**Curation rule:** company boards come only from the `company_boards` Data Table, maintained by a person. Ashby's terms restrict aggregating postings indiscriminately, so no discovery/enumeration of ATS customers is ever automated.

## 5. Mailboxes

| Provider | n8n node | Credential |
|---|---|---|
| Gmail / Google Workspace | Gmail Trigger | Gmail OAuth2 (read + modify labels) |
| Microsoft 365 / Outlook | Microsoft Outlook Trigger | Microsoft Outlook OAuth2 |
| Any IMAP mailbox | Email Trigger (IMAP) | IMAP credential (app password issued for that dedicated mailbox only) |
| Forwarding address | any of the above | — |

## Recommended initial set

Upwork (once approved), Freelancer.com, Himalayas, Jobicy, Remote OK, Remotive, We Work Remotely, Greenhouse, Lever, Gmail or Microsoft 365 alerts, LinkedIn alerts, Naukri alerts.
