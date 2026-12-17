---
prompt: research_campaign
version: 1
provider: gemini_deep_research
---

Research the market described below and identify **organizations with a documented operational need** that a configurable business application (structured data, forms, business rules, approval workflows, role-based access, reports and dashboards) could materially improve.

Objective: {{objective}}
Industries: {{industries}}
Geographies: {{geographies}}
Ideal customer profile: {{icp}}

Look for these signals: expansion (new sites, branches, distribution centres), manual processes (spreadsheets, email approvals, paper forms), hiring for operations/ERP/reporting roles, regulatory change (new reporting, audit, traceability obligations), procurement notices and RFPs for business systems, repeated public customer complaints about booking/delivery/billing/status, technology gaps (disconnected legacy systems), growth funding with visible operating complexity, and freelance/job postings requesting ERP/CRM/inventory/workflow systems.

Rules:
- Every claim must cite a **traceable source URL** with title, publisher and publication date when available.
- Clearly separate **fact** (stated in a source) from **inference** (your interpretation). Label inferences.
- Do not guess unavailable data. Write "unknown" instead.
- Organization-level public information only. Do **not** collect personal data about individuals beyond public role titles.
- A directory listing alone is not evidence of need.
- Respect source terms: do not use content behind logins or paywalls.

Output a report with: an executive summary; then one section per organization containing name, website, industry, locations, the business problem, the intent signal, a legitimate organizational contact route (e.g. a public contact page), and a numbered list of claims, each with its source URL, title, publisher, date and a short supporting excerpt.
