#!/usr/bin/env node
// Generates n8n/workflows/*.json from code. Run: npm run build:workflows
// Code-node glue below is written as real JS functions so it is syntax-checked; only the body is emitted.
// n8n globals ($, $input, this.helpers) are only available at runtime inside n8n.
/* eslint-disable no-undef */
import { writeFileSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Workflow, CRED, ROOT, TABLE_KEYS } from './lib/wf.mjs';
import { buildResearchWorkflows } from './workflows/research.mjs';

const OUT = join(ROOT, 'n8n', 'workflows');
const schema = (f) => JSON.parse(readFileSync(join(ROOT, 'openclaw', 'schemas', f), 'utf8'));
const prompt = (f) => readFileSync(join(ROOT, 'openclaw', 'prompts', f), 'utf8');
const PROFILE = readFileSync(join(ROOT, 'config', 'appwithai-profile.md'), 'utf8');
// Real OpenClaw gateway: one OpenAI-compatible endpoint, task chosen by the prompt.
const OC_CHAT = (body) => ({ method: 'POST', url: `={{ ${OC} }}/v1/chat/completions`, cred: CRED.openclaw, jsonBody: body });
const OC = "$('Get settings').all().find((i) => i.json.setting_key === 'openclaw_base_url')?.json.value || 'http://openclaw:18789'";
const SETTING = (k) => `$('Get settings').all().find((i) => i.json.setting_key === '${k}')?.json.value`;
const workflows = [];

// ============================================================================
// 00-error-handler
// ============================================================================
{
  const w = new Workflow('00-error-handler', '00 Error handler', { errorWorkflow: false });
  w.add('Error Trigger', 'n8n-nodes-base.errorTrigger', 1, {});
  w.dtGet('Get settings', 'settings');
  w.code('Build alert', [], async function () {
    const e = $('Error Trigger').first().json;
    const exec = e.execution || {};
    const wf = (e.workflow && e.workflow.name) || 'unknown';
    const message = String((exec.error && exec.error.message) || (e.trigger && e.trigger.error && e.trigger.error.message) || 'Unknown error').slice(0, 500);
    const now = new Date().toISOString();
    return [{
      json: {
        run: { run_id: `err_${exec.id || Date.now()}`, workflow: wf, source_id: '', started_at: now, finished_at: now, fetched: 0, new: 0, duplicates: 0, filtered: 0, errors: 1, error_message: message },
        discord: {
          content: `:warning: **${wf}** failed at node \`${exec.lastNodeExecuted || '?'}\`\n${message}\n${exec.url || ''}`.slice(0, 1900),
          allowed_mentions: { parse: [] },
        },
      },
    }];
  });
  w.dtInsert('Log run', 'runs', "$('Build alert').first().json.run");
  w.discord('Post to #job-ops', SETTING('discord_channel_ops'), "$('Build alert').first().json.discord", { retryOnFail: false });
  w.chain('Error Trigger', 'Get settings', 'Build alert', 'Log run', 'Post to #job-ops');
  workflows.push(w);
}

// ============================================================================
// 01-dispatcher
// ============================================================================
{
  const w = new Workflow('01-dispatcher', '01 Dispatcher');
  w.add('Every 10 minutes', 'n8n-nodes-base.scheduleTrigger', 1.2, { rule: { interval: [{ field: 'minutes', minutesInterval: 10 }] } });
  w.dtGet('Get settings', 'settings', [], { executeOnce: true });
  w.dtGet('Get sources', 'sources', [['enabled', 'isTrue']], { executeOnce: true });
  w.dtGet('Get company boards', 'company_boards', [['enabled', 'isTrue']], { executeOnce: true });
  w.code('Plan runs', [], async function () {
    const now = Date.now();
    const S = Object.fromEntries($('Get settings').all().map((i) => [i.json.setting_key, String(i.json.value ?? '')]));
    if (S.system_paused === 'true') return []; // /system pause stops scheduled work
    const boards = $('Get company boards').all().map((i) => i.json).filter((b) => b.board_id);
    const out = [];
    for (const { json: s } of $('Get sources').all()) {
      if (!s.source_id || ['email', 'webhook', 'mcp'].includes(s.mechanism)) continue;
      if (!s.adapter_workflow_id) continue; // linked by scripts/n8n-sync.mjs or by hand after import
      const last = s.last_success_at ? Date.parse(s.last_success_at) : 0;
      if (now - last < Number(s.poll_minutes || 60) * 60000) continue;
      const base = { source_id: s.source_id, adapter_workflow_id: s.adapter_workflow_id, error_count: Number(s.error_count || 0), last_success_at: s.last_success_at || null, started_at: new Date(now).toISOString() };
      if (s.category === 'company_board') {
        for (const b of boards.filter((x) => x.platform === s.source_id)) {
          out.push({ json: { ...base, run_id: `run_${now}_${b.board_id}`, cursor: b.last_polled_at || '', board: b } });
        }
      } else {
        out.push({ json: { ...base, run_id: `run_${now}_${s.source_id}`, cursor: s.last_cursor || '', board: null } });
      }
    }
    return out;
  });
  w.add('Loop over runs', 'n8n-nodes-base.splitInBatches', 3, { batchSize: 1, options: {} });
  w.execWf('Run adapter', null, { dynamicIdExpr: '={{ $json.adapter_workflow_id }}' }, { onError: 'continueRegularOutput', lane: 1 });
  w.code('Collect', [], async function () {
    const plan = $('Loop over runs').first().json;
    const results = $input.all().map((i) => i.json);
    const err = results.find((r) => r.error);
    const res = results.find((r) => r.kind === 'adapter_result') || {};
    return [{ json: { plan, error: err ? String(err.error.message || err.error) : '', raw_postings: res.raw_postings || [], next_cursor: res.next_cursor || plan.cursor, fetched: res.fetched || 0 } }];
  }, { lane: 1 });
  w.execWf('Normalize & dedupe', '30-normalize-dedupe', { wait: true }, { lane: 1, alwaysOutputData: true });
  w.code('Source state', [], async function () {
    const c = $('Collect').first().json;
    const r = ($input.all()[0] || { json: {} }).json;
    const S = Object.fromEntries($('Get settings').all().map((i) => [i.json.setting_key, String(i.json.value ?? '')]));
    const now = new Date().toISOString();
    const failed = Boolean(c.error);
    const errorCount = failed ? c.plan.error_count + 1 : 0;
    const disable = failed && errorCount >= Number(S.source_failure_disable_after || 5);
    return [{
      json: {
        source: {
          source_id: c.plan.source_id,
          enabled: !disable,
          error_count: errorCount,
          last_cursor: failed || c.plan.board ? c.plan.cursor : c.next_cursor,
          last_success_at: failed ? c.plan.last_success_at || null : now,
        },
        board: c.plan.board ? { board_id: c.plan.board.board_id, last_polled_at: failed ? c.plan.board.last_polled_at || null : now } : null,
        run: {
          run_id: c.plan.run_id, workflow: '01-dispatcher', source_id: c.plan.source_id, started_at: c.plan.started_at, finished_at: now,
          fetched: c.fetched, new: r.new || 0, duplicates: r.duplicates || 0, filtered: r.filtered || 0, errors: (failed ? 1 : 0) + (r.errors || 0),
          error_message: c.error.slice(0, 500),
        },
        disabled_now: disable,
        alert: disable ? { content: `:no_entry: Source **${c.plan.source_id}** auto-disabled after ${errorCount} consecutive failures. Last error: ${c.error.slice(0, 300)}`, allowed_mentions: { parse: [] } } : null,
      },
    }];
  }, { lane: 1 });
  w.dtUpdate('Update source', 'sources', 'source_id', "={{ $('Source state').first().json.source.source_id }}", "$('Source state').first().json.source",
    ['enabled', 'error_count', 'last_cursor', 'last_success_at'], { lane: 1 });
  w.dtUpdate('Update board', 'company_boards', 'board_id', "={{ ($('Source state').first().json.board || {}).board_id || '__none__' }}", "($('Source state').first().json.board || {})",
    ['last_polled_at'], { lane: 1, alwaysOutputData: true });
  w.dtInsert('Log run', 'runs', "$('Source state').first().json.run", { lane: 1 });
  w.add('Disabled now?', 'n8n-nodes-base.if', 2, {
    conditions: { options: { caseSensitive: true, typeValidation: 'loose' }, combinator: 'and', conditions: [{ leftValue: "={{ $('Source state').first().json.disabled_now }}", rightValue: true, operator: { type: 'boolean', operation: 'true', singleValue: true } }] },
    options: {},
  }, { lane: 1 });
  w.discord('Alert #job-ops', SETTING('discord_channel_ops'), "$('Source state').first().json.alert", { lane: 2 });

  w.chain('Every 10 minutes', 'Get settings', 'Get sources', 'Get company boards', 'Plan runs', 'Loop over runs');
  w.connect('Loop over runs', 'Run adapter', 1);
  w.chain('Run adapter', 'Collect', 'Normalize & dedupe', 'Source state', 'Update source', 'Update board', 'Log run', 'Disabled now?');
  w.connect('Disabled now?', 'Alert #job-ops', 0);
  w.connect('Alert #job-ops', 'Loop over runs');
  w.connect('Disabled now?', 'Loop over runs', 1);
  workflows.push(w);
}

// ============================================================================
// Adapters
// ============================================================================
function adapterTrigger(w) {
  return w.add('When called by dispatcher', 'n8n-nodes-base.executeWorkflowTrigger', 1.1, { inputSource: 'passthrough' });
}

// 10 — Himalayas (reference adapter)
{
  const w = new Workflow('10-adapter-himalayas', '10 Adapter · Himalayas');
  adapterTrigger(w);
  w.http('Fetch Himalayas jobs', {
    url: 'https://himalayas.app/jobs/api',
    query: { limit: 20, offset: 0 },
    options: {
      pagination: {
        pagination: {
          parameters: { parameters: [{ type: 'qs', name: 'offset', value: '={{ $pageCount * 20 }}' }] },
          paginationCompleteWhen: 'other',
          completeExpression: "={{ !$response.body.jobs || $response.body.jobs.length < 20 || ($('When called by dispatcher').first().json.cursor && $response.body.jobs.length && ($response.body.jobs[$response.body.jobs.length - 1].pubDate * 1000) <= Date.parse($('When called by dispatcher').first().json.cursor)) }}",
          limitPagesFetched: true,
          maxRequests: 5,
          requestInterval: 1000,
        },
      },
    },
  });
  w.code('To raw postings', [], async function () {
    const input = $('When called by dispatcher').first().json;
    const cursor = input.cursor ? Date.parse(input.cursor) : 0;
    const jobs = $input.all().flatMap((i) => i.json.jobs || []);
    const now = new Date().toISOString();
    const raw = [];
    let newest = cursor;
    for (const j of jobs) {
      const pub = (j.pubDate || 0) * 1000;
      if (cursor && pub && pub <= cursor) continue;
      newest = Math.max(newest, pub);
      raw.push({ kind: 'raw_posting', source_id: 'himalayas', external_id: String(j.guid || j.applicationLink), url: j.guid || j.applicationLink, raw_payload: JSON.stringify(j), fetched_at: now });
    }
    return [{ json: { kind: 'adapter_result', source_id: 'himalayas', raw_postings: raw, next_cursor: newest ? new Date(newest).toISOString() : input.cursor, fetched: jobs.length, errors: 0 } }];
  });
  w.chain('When called by dispatcher', 'Fetch Himalayas jobs', 'To raw postings');
  workflows.push(w);
}

// 11 — Greenhouse boards
{
  const w = new Workflow('11-adapter-greenhouse', '11 Adapter · Greenhouse board');
  adapterTrigger(w);
  w.http('Fetch Greenhouse board', {
    url: '=https://boards-api.greenhouse.io/v1/boards/{{ encodeURIComponent($json.board.identifier) }}/jobs',
    query: { content: 'true' },
  });
  w.code('To raw postings', [], async function () {
    const input = $('When called by dispatcher').first().json;
    const jobs = $input.all().flatMap((i) => i.json.jobs || []);
    const now = new Date().toISOString();
    const raw = jobs.map((job) => ({ kind: 'raw_posting', source_id: 'greenhouse', external_id: String(job.id), url: job.absolute_url, raw_payload: JSON.stringify({ job, board: input.board }), fetched_at: now }));
    return [{ json: { kind: 'adapter_result', source_id: 'greenhouse', raw_postings: raw, next_cursor: now, fetched: jobs.length, errors: 0 } }];
  });
  w.chain('When called by dispatcher', 'Fetch Greenhouse board', 'To raw postings');
  workflows.push(w);
}

// 12 — Lever boards
{
  const w = new Workflow('12-adapter-lever', '12 Adapter · Lever board');
  adapterTrigger(w);
  w.http('Fetch Lever postings', {
    url: '=https://api.lever.co/v0/postings/{{ encodeURIComponent($json.board.identifier) }}',
    query: { mode: 'json' },
  });
  w.code('To raw postings', [], async function () {
    const input = $('When called by dispatcher').first().json;
    const jobs = $input.all().map((i) => i.json).filter((j) => j && j.id && j.text);
    const now = new Date().toISOString();
    const raw = jobs.map((job) => ({ kind: 'raw_posting', source_id: 'lever', external_id: String(job.id), url: job.hostedUrl, raw_payload: JSON.stringify({ job, board: input.board }), fetched_at: now }));
    return [{ json: { kind: 'adapter_result', source_id: 'lever', raw_postings: raw, next_cursor: now, fetched: jobs.length, errors: 0 } }];
  });
  w.chain('When called by dispatcher', 'Fetch Lever postings', 'To raw postings');
  workflows.push(w);
}

// 16 — Public feeds: Remote OK, Remotive, Jobicy, We Work Remotely
{
  const w = new Workflow('16-adapter-feeds', '16 Adapter · Public feeds (Remote OK, Remotive, Jobicy, WWR)');
  adapterTrigger(w);
  const rule = (v) => ({ conditions: { options: { caseSensitive: true, typeValidation: 'strict' }, combinator: 'and', conditions: [{ leftValue: '={{ $json.source_id }}', rightValue: v, operator: { type: 'string', operation: 'equals' } }] }, renameOutput: true, outputKey: v });
  w.add('By source', 'n8n-nodes-base.switch', 3, { rules: { values: ['remoteok', 'remotive', 'jobicy', 'weworkremotely'].map(rule) }, options: {} });
  w.http('Fetch Remote OK', { url: 'https://remoteok.com/api' }, { lane: 0 });
  w.http('Fetch Remotive', { url: 'https://remotive.com/api/remote-jobs', query: { category: 'software-dev' } }, { lane: 1 });
  w.http('Fetch Jobicy', { url: 'https://jobicy.com/api/v2/remote-jobs', query: { count: 50 } }, { lane: 2 });
  w.code('WWR feed list', [], async function () {
    return [
      'https://weworkremotely.com/categories/remote-programming-jobs.rss',
      'https://weworkremotely.com/categories/remote-full-stack-programming-jobs.rss',
      'https://weworkremotely.com/categories/remote-product-jobs.rss',
    ].map((feed_url) => ({ json: { feed_url } }));
  }, { lane: 3 });
  w.add('Read WWR RSS', 'n8n-nodes-base.rssFeedRead', 1.1, { url: '={{ $json.feed_url }}', options: {} }, { lane: 3 });

  const wrap = (name, sourceId, extract, lane) =>
    w.code(name, [], extract, { lane, inject: { SOURCE_ID: sourceId } });
  wrap('Wrap Remote OK', 'remoteok', async function () {
    const now = new Date().toISOString();
    const jobs = $input.all().map((i) => i.json).filter((j) => j && j.id && j.position); // first element is the legal notice
    const raw = jobs.map((j) => ({ kind: 'raw_posting', source_id: __SOURCE_ID__, external_id: String(j.id), url: j.url, raw_payload: JSON.stringify(j), fetched_at: now }));
    return [{ json: { kind: 'adapter_result', source_id: __SOURCE_ID__, raw_postings: raw, next_cursor: now, fetched: jobs.length, errors: 0 } }];
  }, 0);
  wrap('Wrap Remotive', 'remotive', async function () {
    const now = new Date().toISOString();
    const jobs = $input.all().flatMap((i) => i.json.jobs || []);
    const raw = jobs.map((j) => ({ kind: 'raw_posting', source_id: __SOURCE_ID__, external_id: String(j.id), url: j.url, raw_payload: JSON.stringify(j), fetched_at: now }));
    return [{ json: { kind: 'adapter_result', source_id: __SOURCE_ID__, raw_postings: raw, next_cursor: now, fetched: jobs.length, errors: 0 } }];
  }, 1);
  wrap('Wrap Jobicy', 'jobicy', async function () {
    const now = new Date().toISOString();
    const jobs = $input.all().flatMap((i) => i.json.jobs || []);
    const raw = jobs.map((j) => ({ kind: 'raw_posting', source_id: __SOURCE_ID__, external_id: String(j.id), url: j.url, raw_payload: JSON.stringify(j), fetched_at: now }));
    return [{ json: { kind: 'adapter_result', source_id: __SOURCE_ID__, raw_postings: raw, next_cursor: now, fetched: jobs.length, errors: 0 } }];
  }, 2);
  wrap('Wrap WWR', 'weworkremotely', async function () {
    const now = new Date().toISOString();
    const items = $input.all().map((i) => i.json).filter((j) => j && (j.guid || j.link));
    const raw = items.map((j) => ({ kind: 'raw_posting', source_id: __SOURCE_ID__, external_id: String(j.guid || j.link), url: j.link, raw_payload: JSON.stringify(j), fetched_at: now }));
    return [{ json: { kind: 'adapter_result', source_id: __SOURCE_ID__, raw_postings: raw, next_cursor: now, fetched: items.length, errors: 0 } }];
  }, 3);

  w.connect('When called by dispatcher', 'By source');
  w.connect('By source', 'Fetch Remote OK', 0);
  w.connect('By source', 'Fetch Remotive', 1);
  w.connect('By source', 'Fetch Jobicy', 2);
  w.connect('By source', 'WWR feed list', 3);
  w.chain('Fetch Remote OK', 'Wrap Remote OK');
  w.chain('Fetch Remotive', 'Wrap Remotive');
  w.chain('Fetch Jobicy', 'Wrap Jobicy');
  w.chain('WWR feed list', 'Read WWR RSS', 'Wrap WWR');
  workflows.push(w);
}

// ============================================================================
// 20-email-ingest
// ============================================================================
{
  const w = new Workflow('20-email-ingest', '20 Email ingest (alert mailbox)');
  w.add('Gmail: new alert mail', 'n8n-nodes-base.gmailTrigger', 1.2, {
    pollTimes: { item: [{ mode: 'everyMinute' }] },
    simple: false,
    filters: { q: 'in:inbox -label:jobs-processed' },
    options: {},
  }, { credentials: { gmailOAuth2: { id: '', name: 'Job Alerts Mailbox (Gmail OAuth2)' } } });
  w.dtGet('Get settings', 'settings', [], { executeOnce: true });
  w.dtGet('Get email routes', 'email_routes', [], { executeOnce: true });
  w.code('Emails', [], async function () {
    return $('Gmail: new alert mail').all().map((i) => ({ json: i.json }));
  });
  w.add('Loop over emails', 'n8n-nodes-base.splitInBatches', 3, { batchSize: 1, options: {} });
  w.dtGet('Already processed?', 'email_messages', [['message_id', 'eq', "={{ $json.headers?.['message-id'] || $json.messageId || $json.id }}"]], { lane: 1 });
  w.code('Route & parse', ['hash', 'text', 'alert-common', 'parser-linkedin', 'parser-naukri', 'email-route', 'openclaw-chat'], async function () {
    const m = $('Loop over emails').first().json;
    const messageId = (m.headers && m.headers['message-id']) || m.messageId || m.id;
    const seen = $('Already processed?').all().some((i) => i.json.message_id === messageId);
    if (seen) return [{ json: { route: 'skip' } }];
    const routes = $('Get email routes').all().map((i) => i.json).filter((r) => r.route_id);
    const from = (m.from && (m.from.text || (m.from.value && m.from.value[0] && m.from.value[0].address))) || m.from || '';
    const subject = m.subject || '';
    const html = m.html || m.textAsHtml || '';
    const text = m.text || htmlToText(html);
    const r = routeEmail({ from: String(from), subject }, routes);
    const classification = classifyEmail(subject, text);
    const now = new Date().toISOString();
    const msgHash = sha256(messageId);
    const ym = now.slice(0, 7).replace('-', '/');
    const email_row = {
      message_id: messageId, mailbox: 'gmail', sender_domain: r.sender_domain, subject: subject.slice(0, 300), detected_source: r.source_id,
      classification, parser: r.parser, parse_status: 'ignored', posting_keys: '', message_path: `/data/artifacts/email/${ym}/${msgHash}.json`, received_at: m.date || now,
    };
    const base = { email_row, raw_postings: [], message_file: { subject, from: String(from), date: m.date || now, text, html } };
    const wrap = (jobs) => jobs.map((j) => ({ kind: 'raw_posting', source_id: j.source_id || r.source_id, external_id: j.external_id || '', url: j.url, raw_payload: JSON.stringify({ ...j, source_id: j.source_id || r.source_id }), fetched_at: now }));

    if (['status_update', 'interview', 'offer', 'proposal_response'].includes(classification)) {
      email_row.parse_status = 'parsed';
      return [{ json: { ...base, route: 'status', status_post: { content: `:envelope: **${classification.replace('_', ' ')}** from ${r.sender_domain}: ${subject}`.slice(0, 1900), allowed_mentions: { parse: [] } } } }];
    }
    if (!['job_alert', 'invitation', 'recruiter'].includes(classification) && r.source_id === 'unknown') {
      return [{ json: { ...base, route: 'ignore' } }];
    }
    let jobs = [];
    if (r.parser === 'dedicated:linkedin-alert') jobs = parseLinkedinAlert(html);
    if (r.parser === 'dedicated:naukri-alert') jobs = parseNaukriAlert(html);
    if (jobs.length) {
      email_row.parse_status = 'parsed';
      email_row.parser = r.parser;
      return [{ json: { ...base, route: 'parsed', raw_postings: wrap(jobs) } }];
    }
    email_row.parser = 'llm_fallback';
    return [{
      json: {
        ...base,
        route: 'llm',
        ops_alert: r.parser.startsWith('dedicated:') ? { content: `:jigsaw: Parser \`${r.parser}\` found 0 jobs in "${subject.slice(0, 120)}" — falling back to LLM extraction. Template may have changed.`, allowed_mentions: { parse: [] } } : null,
        llm_request: buildChatRequest({
          prompt: __EXTRACT_PROMPT__, schema: __EXTRACTION_SCHEMA__,
          input: { sender_domain: r.sender_domain, subject, text: text.slice(0, 20000), html_excerpt: html.slice(0, 20000) },
        }),
      },
    }];
  }, { lane: 1, inject: { EXTRACT_PROMPT: prompt('extract_from_email.md'), EXTRACTION_SCHEMA: schema('email-extraction.schema.json') } });
  const routeRule = (v) => ({ conditions: { options: { caseSensitive: true, typeValidation: 'strict' }, combinator: 'and', conditions: [{ leftValue: '={{ $json.route }}', rightValue: v, operator: { type: 'string', operation: 'equals' } }] }, renameOutput: true, outputKey: v });
  w.add('Route', 'n8n-nodes-base.switch', 3, { rules: { values: ['skip', 'parsed', 'llm', 'status', 'ignore'].map(routeRule) }, options: {} }, { lane: 1 });
  w.http('OpenClaw extract', { ...OC_CHAT('={{ JSON.stringify($json.llm_request) }}'), options: { timeout: 300000 } }, { lane: 2, onError: 'continueRegularOutput' });
  w.code('LLM result', ['schema-validate', 'openclaw-chat'], async function () {
    const base = $('Route & parse').first().json;
    const parsed = parseChatResponse($input.first().json);
    const res = parsed.value || {};
    const errors = parsed.error ? [parsed.error] : validateSchema(__EXTRACTION_SCHEMA__, res);
    const email_row = { ...base.email_row };
    const now = new Date().toISOString();
    if (errors.length || res.confidence < 0.7) {
      email_row.parse_status = errors.length ? 'failed' : 'low_confidence';
      const why = errors.length ? errors.slice(0, 3).join('; ') : `confidence ${res.confidence}`;
      return [{ json: { ...base, email_row, raw_postings: [], ops_alert: { content: `:mag: Manual check needed — ${email_row.sender_domain}: "${email_row.subject}" (${why})`.slice(0, 1900), allowed_mentions: { parse: [] } } } }];
    }
    email_row.parse_status = 'parsed';
    email_row.classification = res.classification;
    const raw = res.jobs.map((j) => ({
      kind: 'raw_posting', source_id: email_row.detected_source, external_id: j.external_id || '', url: j.url,
      raw_payload: JSON.stringify({ ...j, source_id: email_row.detected_source, budget_text: j.budget_text || '' }), fetched_at: now,
    }));
    return [{ json: { ...base, email_row, raw_postings: raw } }];
  }, { lane: 2, inject: { EXTRACTION_SCHEMA: schema('email-extraction.schema.json') } });
  w.discord('Post status update', SETTING('discord_channel_ops'), "$json.status_post", { lane: 3 });
  w.code('Unify', [], async function () {
    const j = $input.first().json;
    return [{ json: j.email_row ? j : $('Route & parse').first().json }];
  }, { lane: 1 });
  w.execWf('Normalize & dedupe', '30-normalize-dedupe', { wait: true }, { lane: 1, alwaysOutputData: true });
  w.code('Email row', [], async function () {
    const u = $('Unify').first().json;
    const keys = ($input.all().map((i) => i.json.posting_keys || []).flat()).join(',');
    return [{ json: { row: { ...u.email_row, posting_keys: keys || u.email_row.posting_keys } } }];
  }, { lane: 1 });
  w.dtUpsert('Save email record', 'email_messages', 'message_id', '$json.row', { lane: 1 });
  w.code('Message file', [], async function () {
    const u = $('Unify').first().json;
    const buf = Buffer.from(JSON.stringify(u.message_file || {}, null, 2), 'utf8');
    const path = u.email_row.message_path;
    return [{ json: { path, ops_alert: u.ops_alert || null }, binary: { data: await this.helpers.prepareBinaryData(buf, path.split('/').pop(), 'application/json') } }];
  }, { lane: 1 });
  w.add('Write message file', 'n8n-nodes-base.readWriteFile', 1, { operation: 'write', fileName: '={{ $json.path }}', dataPropertyName: 'data', options: {} }, { lane: 1 });
  w.add('Ops alert?', 'n8n-nodes-base.if', 2, {
    conditions: { options: { caseSensitive: true, typeValidation: 'loose' }, combinator: 'and', conditions: [{ leftValue: "={{ !!$('Message file').first().json.ops_alert }}", rightValue: true, operator: { type: 'boolean', operation: 'true', singleValue: true } }] },
    options: {},
  }, { lane: 1 });
  w.discord('Alert #job-ops', SETTING('discord_channel_ops'), "$('Message file').first().json.ops_alert", { lane: 2 });
  w.add('Label processed', 'n8n-nodes-base.gmail', 2.1, {
    resource: 'message', operation: 'addLabels',
    messageId: "={{ $('Loop over emails').first().json.id }}",
    labelIds: `={{ [${SETTING('gmail_processed_label_id')}] }}`,
  }, { lane: 1, credentials: { gmailOAuth2: { id: '', name: 'Job Alerts Mailbox (Gmail OAuth2)' } } });

  w.chain('Gmail: new alert mail', 'Get settings', 'Get email routes', 'Emails', 'Loop over emails');
  w.connect('Loop over emails', 'Already processed?', 1);
  w.chain('Already processed?', 'Route & parse', 'Route');
  w.connect('Route', 'Loop over emails', 0); // skip
  w.connect('Route', 'Unify', 1); // parsed
  w.connect('Route', 'OpenClaw extract', 2); // llm
  w.connect('Route', 'Post status update', 3); // status
  w.connect('Route', 'Unify', 4); // ignore
  w.chain('OpenClaw extract', 'LLM result', 'Unify');
  w.connect('Post status update', 'Unify');
  w.chain('Unify', 'Normalize & dedupe', 'Email row', 'Save email record', 'Message file', 'Write message file', 'Ops alert?');
  w.connect('Ops alert?', 'Alert #job-ops', 0);
  w.connect('Ops alert?', 'Label processed', 1);
  w.connect('Alert #job-ops', 'Label processed');
  w.connect('Label processed', 'Loop over emails');
  workflows.push(w);
}

// ============================================================================
// 25-webhook-intake (OpenClaw MCP research results, external tools)
// ============================================================================
{
  const w = new Workflow('25-webhook-intake', '25 Webhook · Intake');
  w.add('Intake webhook', 'n8n-nodes-base.webhook', 2, { httpMethod: 'POST', path: 'intake', authentication: 'headerAuth', responseMode: 'responseNode', options: {} },
    { webhookId: 'intake', credentials: { httpHeaderAuth: { id: '', name: 'Intake Webhook (Header Auth)' } } });
  w.code('Validate intake', [], async function () {
    const body = $input.first().json.body || {};
    const jobs = Array.isArray(body.jobs) ? body.jobs.slice(0, 50) : [];
    const sourceId = String(body.source_id || 'manual').replace(/[^a-z0-9_-]/gi, '').slice(0, 40) || 'manual';
    const now = new Date().toISOString();
    const valid = jobs.filter((j) => j && typeof j.title === 'string' && typeof j.url === 'string' && /^https:\/\//.test(j.url));
    const raw = valid.map((j) => ({
      kind: 'raw_posting', source_id: sourceId, external_id: String(j.external_id || ''), url: j.url,
      raw_payload: JSON.stringify({ source_id: sourceId, external_id: j.external_id || '', url: j.url, title: j.title.slice(0, 300), company: String(j.company || '').slice(0, 200), location: String(j.location || '').slice(0, 200), budget_text: String(j.budget_text || ''), description: String(j.description || '').slice(0, 20000) }),
      fetched_at: now,
    }));
    return [{ json: { status: raw.length ? 202 : 400, response: { accepted: raw.length, rejected: jobs.length - raw.length }, raw_postings: raw } }];
  });
  w.add('Respond', 'n8n-nodes-base.respondToWebhook', 1.1, { respondWith: 'json', responseBody: '={{ JSON.stringify($json.response) }}', options: { responseCode: '={{ $json.status }}' } });
  w.execWf('Normalize & dedupe', '30-normalize-dedupe', { wait: false });
  w.chain('Intake webhook', 'Validate intake', 'Respond', 'Normalize & dedupe');
  workflows.push(w);
}

// ============================================================================
// 30-normalize-dedupe
// ============================================================================
{
  const w = new Workflow('30-normalize-dedupe', '30 Normalize & dedupe');
  w.add('When called', 'n8n-nodes-base.executeWorkflowTrigger', 1.1, { inputSource: 'passthrough' });
  w.dtGet('Get settings', 'settings', [], { executeOnce: true });
  w.dtGet('Get filters', 'filters', [['enabled', 'isTrue']], { executeOnce: true });
  w.code('Normalize', ['hash', 'canonicalize-url', 'text', 'posting', 'normalize-himalayas', 'normalize-greenhouse', 'normalize-lever', 'normalize-feeds'], async function () {
    const now = new Date().toISOString();
    const raws = $('When called').all().flatMap((i) => (Array.isArray(i.json.raw_postings) ? i.json.raw_postings : i.json.kind === 'raw_posting' ? [i.json] : []));
    const N = {
      himalayas: (p) => normalizeHimalayas(p),
      greenhouse: (p) => normalizeGreenhouse(p.job, p.board),
      lever: (p) => normalizeLever(p.job, p.board),
      remoteok: normalizeRemoteOk,
      remotive: normalizeRemotive,
      jobicy: normalizeJobicy,
      weworkremotely: normalizeWwr,
    };
    // Alert / intake sources already carry canonical-ish fields; parse budget text if present.
    const passthrough = (p) => Object.assign({}, p, p.budget_text ? parseBudget(p.budget_text) : {}, { description: p.description || '' });
    const seen = new Set();
    const out = [];
    let errors = 0;
    for (const r of raws) {
      try {
        const payload = JSON.parse(r.raw_payload);
        const f = (N[r.source_id] || passthrough)(payload);
        f.source_id = f.source_id || r.source_id;
        delete f.budget_text;
        const { posting, description_full } = buildPosting(f, now);
        if (seen.has(posting.posting_key)) continue;
        seen.add(posting.posting_key);
        out.push({ json: { row: posting, description_full } });
      } catch (e) {
        errors++;
      }
    }
    if (!out.length) return [{ json: { empty: true, normalize_errors: errors } }];
    out.forEach((o) => { o.json.normalize_errors = errors; });
    return out;
  });
  w.add('Anything to do?', 'n8n-nodes-base.if', 2, {
    conditions: { options: { caseSensitive: true, typeValidation: 'loose' }, combinator: 'and', conditions: [{ leftValue: '={{ $json.empty }}', rightValue: true, operator: { type: 'boolean', operation: 'true', singleValue: true } }] },
    options: {},
  });
  w.add('Loop over postings', 'n8n-nodes-base.splitInBatches', 3, { batchSize: 1, options: {} });
  w.dtGet('Get by key', 'postings', [['posting_key', 'eq', '={{ $json.row.posting_key }}']], { lane: 1 });
  w.dtGet('Get by content hash', 'postings', [['content_hash', 'eq', "={{ $('Loop over postings').first().json.row.content_hash }}"]], { lane: 1 });
  w.code('Decide', ['prefilter'], async function () {
    const cur = $('Loop over postings').first().json;
    const now = new Date().toISOString();
    const existing = $('Get by key').all().map((i) => i.json).filter((r) => r.posting_key);
    if (existing.length) {
      const ex = existing[0];
      return [{ json: { decision: 'update', row: { posting_key: ex.posting_key, expires_at: cur.row.expires_at || ex.expires_at || null, updated_at: now } } }];
    }
    const RANK = { greenhouse: 0, lever: 0, ashby: 0, workable: 0, company_rss: 0, company_webhook: 0, upwork: 1, freelancer: 1, fiverr: 1, himalayas: 2, jobicy: 2, remoteok: 2, remotive: 2, weworkremotely: 2 };
    const rank = (s) => (s in RANK ? RANK[s] : 3);
    const twins = $('Get by content hash').all().map((i) => i.json).filter((r) => r.posting_key && r.status !== 'duplicate');
    if (twins.length) {
      const canon = twins[0];
      if (rank(cur.row.source_id) < rank(canon.source_id) && ['new', 'filtered', 'evaluating', 'scored'].includes(canon.status)) {
        // New posting is the more original source (e.g. company ATS): it becomes canonical.
        return [{ json: { decision: 'supersede', supersedes: canon.posting_key, row: { ...cur.row, status: 'evaluating' }, description_full: cur.description_full } }];
      }
      return [{ json: { decision: 'duplicate', row: { ...cur.row, status: 'duplicate', status_reason: 'content_hash', duplicate_of: canon.posting_key } } }];
    }
    const rules = $('Get filters').all().map((i) => i.json).filter((r) => r.kind);
    const pf = prefilter({ ...cur.row, description_full: cur.description_full }, rules, now);
    if (!pf.pass) return [{ json: { decision: 'filtered', row: { ...cur.row, status: 'filtered', status_reason: pf.reason }, description_full: cur.description_full } }];
    return [{ json: { decision: 'evaluate', row: { ...cur.row, status: 'evaluating', status_reason: '' }, description_full: cur.description_full } }];
  }, { lane: 1 });
  const decRule = (v) => ({ conditions: { options: { caseSensitive: true, typeValidation: 'strict' }, combinator: 'or', conditions: [].concat(v).map((x) => ({ leftValue: '={{ $json.decision }}', rightValue: x, operator: { type: 'string', operation: 'equals' } })) }, renameOutput: true, outputKey: [].concat(v).join('_') });
  w.add('By decision', 'n8n-nodes-base.switch', 3, { rules: { values: [decRule('update'), decRule(['duplicate', 'filtered']), decRule(['evaluate', 'supersede'])] }, options: {} }, { lane: 1 });
  w.dtUpdate('Touch existing', 'postings', 'posting_key', '={{ $json.row.posting_key }}', '$json.row', ['expires_at', 'updated_at'], { lane: 2 });
  w.dtUpsert('Save skipped posting', 'postings', 'posting_key', '$json.row', { lane: 3 });
  w.dtUpsert('Save posting', 'postings', 'posting_key', '$json.row', { lane: 4 });
  w.add('Supersedes another?', 'n8n-nodes-base.if', 2, {
    conditions: { options: { caseSensitive: true, typeValidation: 'loose' }, combinator: 'and', conditions: [{ leftValue: "={{ $('Decide').first().json.decision }}", rightValue: 'supersede', operator: { type: 'string', operation: 'equals' } }] },
    options: {},
  }, { lane: 4 });
  w.dtUpdate('Mark old as duplicate', 'postings', 'posting_key', "={{ $('Decide').first().json.supersedes }}",
    "({ status: 'duplicate', status_reason: 'superseded_by_original_source', duplicate_of: $('Decide').first().json.row.posting_key, updated_at: new Date().toISOString() })",
    ['status', 'status_reason', 'duplicate_of', 'updated_at'], { lane: 5 });
  w.code('Description file', [], async function () {
    const d = $('Decide').first().json;
    const buf = Buffer.from(d.description_full || '', 'utf8');
    return [{ json: { path: d.row.description_path }, binary: { data: await this.helpers.prepareBinaryData(buf, `${d.row.posting_key}.txt`, 'text/plain') } }];
  }, { lane: 4 });
  w.add('Write description', 'n8n-nodes-base.readWriteFile', 1, { operation: 'write', fileName: '={{ $json.path }}', dataPropertyName: 'data', options: {} }, { lane: 4 });
  w.code('Evaluation input', [], async function () {
    const d = $('Decide').first().json;
    return [{ json: { posting_key: d.row.posting_key, description_full: d.description_full } }];
  }, { lane: 4 });
  w.execWf('Evaluate & generate', '40-evaluate-generate', { wait: false }, { lane: 4 });
  w.code('Iteration result', [], async function () {
    const d = $('Decide').first().json;
    return [{ json: { decision: d.decision, posting_key: d.row.posting_key } }];
  }, { lane: 2 });
  w.code('Summary', [], async function () {
    const r = $input.all().map((i) => i.json);
    const count = (...k) => r.filter((x) => k.includes(x.decision)).length;
    const errors = ($('Normalize').first().json.normalize_errors) || 0;
    return [{ json: { fetched: r.length, new: count('evaluate', 'supersede'), duplicates: count('duplicate'), filtered: count('filtered'), updated: count('update'), errors, posting_keys: r.map((x) => x.posting_key) } }];
  });
  w.code('Empty summary', [], async function () {
    return [{ json: { fetched: 0, new: 0, duplicates: 0, filtered: 0, updated: 0, errors: $input.first().json.normalize_errors || 0, posting_keys: [] } }];
  }, { lane: 1 });

  w.chain('When called', 'Get settings', 'Get filters', 'Normalize', 'Anything to do?');
  w.connect('Anything to do?', 'Empty summary', 0);
  w.connect('Anything to do?', 'Loop over postings', 1);
  w.connect('Loop over postings', 'Summary', 0);
  w.connect('Loop over postings', 'Get by key', 1);
  w.chain('Get by key', 'Get by content hash', 'Decide', 'By decision');
  w.connect('By decision', 'Touch existing', 0);
  w.connect('By decision', 'Save skipped posting', 1);
  w.connect('By decision', 'Save posting', 2);
  w.connect('Touch existing', 'Iteration result');
  w.connect('Save skipped posting', 'Iteration result');
  w.chain('Save posting', 'Supersedes another?');
  w.connect('Supersedes another?', 'Mark old as duplicate', 0);
  w.connect('Supersedes another?', 'Description file', 1);
  w.connect('Mark old as duplicate', 'Description file');
  w.chain('Description file', 'Write description', 'Evaluation input', 'Evaluate & generate', 'Iteration result');
  w.connect('Iteration result', 'Loop over postings');
  workflows.push(w);
}

// ============================================================================
// 40-evaluate-generate
// ============================================================================
{
  const w = new Workflow('40-evaluate-generate', '40 Evaluate & generate package');
  w.add('When called', 'n8n-nodes-base.executeWorkflowTrigger', 1.1, { inputSource: 'passthrough' });
  w.dtGet('Get settings', 'settings', [], { executeOnce: true });
  w.dtGet('Get posting', 'postings', [['posting_key', 'eq', "={{ $('When called').first().json.posting_key }}"]], { executeOnce: true });
  w.dtGet('Get source', 'sources', [['source_id', 'eq', '={{ $json.source_id }}']], { executeOnce: true });
  w.dtGet('Get prior proposals', 'proposals', [['posting_key', 'eq', "={{ $('When called').first().json.posting_key }}"]], { executeOnce: true });
  w.code('Evaluate request', ['openclaw-chat'], async function () {
    const p = $('Get posting').first().json;
    if (!p.posting_key) throw new Error(`posting ${$('When called').first().json.posting_key} not found`);
    const input = $('When called').first().json;
    const posting = {
      posting_key: p.posting_key, source_id: p.source_id, url: p.url, title: p.title, company: p.company, location: p.location,
      remote_type: p.remote_type, employment_type: p.employment_type, budget_min: p.budget_min, budget_max: p.budget_max,
      currency: p.currency, rate_type: p.rate_type, skills: p.skills, attribution: p.attribution, posted_at: p.posted_at,
      description: String(input.description_full || p.description_excerpt || '').slice(0, 20000),
    };
    const chat = () => buildChatRequest({ prompt: __EVAL_PROMPT__, schema: __EVAL_SCHEMA__, profile: __PROFILE__, input: { posting } });
    return [{ json: { request: chat(), posting } }];
  }, { inject: { EVAL_PROMPT: prompt('evaluate.md'), EVAL_SCHEMA: schema('evaluation.schema.json'), PROFILE } });
  w.http('OpenClaw evaluate', { ...OC_CHAT('={{ JSON.stringify($json.request) }}'), options: { timeout: 300000 } }, { onError: 'continueRegularOutput' });
  const validateEval = async function () {
    const parsed = parseChatResponse($input.first().json);
    const res = parsed.value || {};
    const errors = parsed.error ? [parsed.error] : validateSchema(__EVAL_SCHEMA__, res);
    const p = $('Evaluate request').first().json.posting;
    return [{
      json: {
        valid: errors.length === 0, errors,
        retry_request: buildChatRequest({ prompt: __EVAL_PROMPT__, schema: __EVAL_SCHEMA__, profile: __PROFILE__, input: { posting: p }, previousErrors: errors }),
        row: errors.length ? null : {
          posting_key: p.posting_key, score: res.score, fit_band: res.fit_band, rationale: res.rationale,
          appwithai_modules: (res.appwithai_modules || []).join(','), risks: res.risks || '', model_version: String(res.model_version || parsed.model || ''),
          prompt_version: 'evaluate@1', evaluated_at: new Date().toISOString(),
        },
      },
    }];
  };
  const evalInject = { EVAL_PROMPT: prompt('evaluate.md'), EVAL_SCHEMA: schema('evaluation.schema.json'), PROFILE };
  w.code('Validate evaluation', ['schema-validate', 'openclaw-chat'], validateEval, { inject: evalInject });
  const isValid = { conditions: { options: { caseSensitive: true, typeValidation: 'loose' }, combinator: 'and', conditions: [{ leftValue: '={{ $json.valid }}', rightValue: true, operator: { type: 'boolean', operation: 'true', singleValue: true } }] }, options: {} };
  w.add('Valid?', 'n8n-nodes-base.if', 2, isValid);
  w.http('OpenClaw evaluate (retry)', { ...OC_CHAT('={{ JSON.stringify($json.retry_request) }}'), options: { timeout: 300000 } }, { lane: 1, onError: 'continueRegularOutput' });
  w.code('Validate retry', ['schema-validate', 'openclaw-chat'], validateEval, { lane: 1, inject: evalInject });
  w.add('Valid after retry?', 'n8n-nodes-base.if', 2, isValid, { lane: 1 });
  w.dtUpdate('Mark posting error', 'postings', 'posting_key', "={{ $('Evaluate request').first().json.posting.posting_key }}",
    "({ status: 'error', status_reason: String(($json.errors || []).join('; ')).slice(0, 300), updated_at: new Date().toISOString() })",
    ['status', 'status_reason', 'updated_at'], { lane: 2 });
  w.discord('Alert #job-ops', SETTING('discord_channel_ops'),
    "({ content: `:robot: OpenClaw output invalid for ${$('Evaluate request').first().json.posting.title}: ${String($('Mark posting error').first().json.status_reason || '').slice(0, 300)}`, allowed_mentions: { parse: [] } })", { lane: 2 });
  w.dtUpsert('Save evaluation', 'evaluations', 'posting_key', '$json.row');
  w.code('Route by score', ['discord-message'], async function () {
    const S = Object.fromEntries($('Get settings').all().map((i) => [i.json.setting_key, String(i.json.value ?? '')]));
    const e = $input.first().json;
    const p = $('Get posting').first().json;
    const threshold = Number(S.score_threshold || 65);
    const passes = Number(e.score) >= threshold;
    const feed = ['strong', 'possible'].includes(e.fit_band)
      ? { content: `**[${e.fit_band} · ${e.score}]** ${p.title} — ${p.company || 'unknown'} (${p.source_id}) · ${formatBudget(p)}\n<${p.url}>${p.attribution ? `\n_${p.attribution}_` : ''}`.slice(0, 1900), allowed_mentions: { parse: [] } }
      : null;
    return [{ json: { passes, feed, posting_update: { status: passes ? 'scored' : 'filtered', status_reason: passes ? '' : `score_below_threshold:${threshold}`, updated_at: new Date().toISOString() } } }];
  });
  w.dtUpdate('Update posting status', 'postings', 'posting_key', "={{ $('Get posting').first().json.posting_key }}", "$('Route by score').first().json.posting_update", ['status', 'status_reason', 'updated_at']);
  w.add('Above threshold?', 'n8n-nodes-base.if', 2, {
    conditions: { options: { caseSensitive: true, typeValidation: 'loose' }, combinator: 'and', conditions: [{ leftValue: "={{ $('Route by score').first().json.passes }}", rightValue: true, operator: { type: 'boolean', operation: 'true', singleValue: true } }] },
    options: {},
  });
  w.discord('Post to #job-feed', SETTING('discord_channel_feed'), "$('Route by score').first().json.feed", { onError: 'continueRegularOutput' });
  w.code('Package request', ['openclaw-chat'], async function () {
    const S = Object.fromEntries($('Get settings').all().map((i) => [i.json.setting_key, String(i.json.value ?? '')]));
    const input = { posting: $('Evaluate request').first().json.posting, evaluation: $('Save evaluation').first().json, appwithai_url: S.appwithai_url || '' };
    return [{ json: { request: buildChatRequest({ prompt: __PKG_PROMPT__, schema: __PACKAGE_SCHEMA__, profile: __PROFILE__, input }) } }];
  }, { inject: { PKG_PROMPT: prompt('generate_package.md'), PACKAGE_SCHEMA: schema('package.schema.json'), PROFILE } });
  w.http('OpenClaw generate package', { ...OC_CHAT('={{ JSON.stringify($json.request) }}'), options: { timeout: 600000 } }, { onError: 'continueRegularOutput' });
  w.code('Validate & render package', ['schema-validate', 'openclaw-chat'], async function () {
    const parsed = parseChatResponse($input.first().json);
    const pkg = parsed.value || {};
    const errors = parsed.error ? [parsed.error] : validateSchema(__PACKAGE_SCHEMA__, pkg);
    if (errors.length) return [{ json: { valid: false, errors } }];
    const p = $('Get posting').first().json;
    const e = $('Save evaluation').first().json;
    const prior = $('Get prior proposals').all().map((i) => Number(i.json.version || 0));
    const version = (prior.length ? Math.max(...prior) : 0) + 1;
    const dir = `/data/artifacts/packages/${p.posting_key}/v${version}`;
    const list = (a) => (a && a.length ? a.map((x) => `- ${x}`).join('\n') : '_None_');
    const md = [
      `# ${p.title}`,
      `**Client:** ${p.company || 'Unknown'} · **Source:** ${p.source_id} · **Posting:** ${p.url}`,
      p.attribution ? `_${p.attribution}_` : '',
      `## 1. Requirement summary\n${pkg.requirement_summary}`,
      `## 2. AppWithAI suitability\n**${e.score}/100 (${e.fit_band})** — ${e.rationale}`,
      `## 3. Entities & relationships\n${pkg.entities.map((x) => `- **${x.name}**: ${x.fields.join(', ')}${x.relationships && x.relationships.length ? ` — ${x.relationships.join('; ')}` : ''}`).join('\n')}`,
      `## 4. Forms & sections\n${pkg.forms.map((f) => `- **${f.name}**: ${f.sections.join(', ')}`).join('\n')}`,
      `## 5. Business rules\n${list(pkg.business_rules)}`,
      `## 6. Workflows & approvals\n${pkg.workflows.map((x) => `- **${x.name}**: ${x.steps.join(' → ')}${x.approvals && x.approvals.length ? ` (approvals: ${x.approvals.join(', ')})` : ''}`).join('\n')}`,
      `## 7. Roles & access\n${pkg.roles.map((r) => `- **${r.name}**: ${r.permissions.join(', ')}`).join('\n')}`,
      `## 8. Reports & dashboards\n${list(pkg.reports)}`,
      `## 9. Integrations\n${list(pkg.integrations)}`,
      `## 10. Milestones (estimates)\n${pkg.milestones.map((m) => `- **${m.name}** (${m.estimate}): ${m.deliverables.join(', ')}`).join('\n')}`,
      pkg.bid ? `## Suggested bid\n${pkg.bid.amount} ${pkg.bid.currency}${pkg.bid.period_days ? ` · ${pkg.bid.period_days} days` : ''}` : '',
      `## Assumptions\n${list(pkg.assumptions)}`,
      `## 11. Proposal\n${pkg.proposal_text}`,
      pkg.model_mmd ? `## 13. Solution model\nSee \`model.mmd\` in this folder.` : '',
    ].filter(Boolean).join('\n\n');
    const files = [
      { path: `${dir}/package.md`, content: md, mime: 'text/markdown' },
      { path: `${dir}/proposal.md`, content: pkg.proposal_text, mime: 'text/markdown' },
    ];
    if (pkg.model_mmd) files.push({ path: `${dir}/model.mmd`, content: pkg.model_mmd, mime: 'text/plain' });
    const proposal = {
      proposal_id: `${p.posting_key}:v${version}`, posting_key: p.posting_key, version, summary: pkg.requirement_summary.slice(0, 1000),
      package_path: `${dir}/package.md`, mmd_path: pkg.model_mmd ? `${dir}/model.mmd` : '', proposal_text_path: `${dir}/proposal.md`,
      bid_amount: pkg.bid ? pkg.bid.amount : null, bid_currency: pkg.bid ? pkg.bid.currency : '', bid_period_days: pkg.bid && pkg.bid.period_days ? pkg.bid.period_days : null,
      created_at: new Date().toISOString(),
    };
    return [{ json: { valid: true, files, proposal } }];
  }, { inject: { PACKAGE_SCHEMA: schema('package.schema.json') } });
  w.add('Package valid?', 'n8n-nodes-base.if', 2, isValid);
  w.code('Package files', [], async function () {
    const out = [];
    for (const f of $input.first().json.files) {
      out.push({ json: { path: f.path }, binary: { data: await this.helpers.prepareBinaryData(Buffer.from(f.content, 'utf8'), f.path.split('/').pop(), f.mime) } });
    }
    return out;
  });
  w.add('Write package files', 'n8n-nodes-base.readWriteFile', 1, { operation: 'write', fileName: '={{ $json.path }}', dataPropertyName: 'data', options: {} });
  w.code('Proposal row', [], async function () {
    return [{ json: { row: $('Validate & render package').first().json.proposal } }];
  });
  w.dtUpsert('Save proposal', 'proposals', 'proposal_id', '$json.row');
  w.code('Approval & review message', ['discord-verify', 'discord-message'], async function () {
    const S = Object.fromEntries($('Get settings').all().map((i) => [i.json.setting_key, String(i.json.value ?? '')]));
    const crypto = require('crypto');
    const p = $('Get posting').first().json;
    const e = $('Save evaluation').first().json;
    const src = $('Get source').first().json;
    const prop = $('Proposal row').first().json.row;
    const a = { approval_id: crypto.randomUUID(), nonce: crypto.randomBytes(9).toString('hex') };
    const ttl = Number(S.approval_ttl_hours || 72);
    const pkgUrl = S.package_base_url && !S.package_base_url.startsWith('REPLACE') ? `${S.package_base_url.replace(/\/$/, '')}/${prop.package_path.replace('/data/artifacts/', '')}` : '';
    const message = buildReviewMessage(p, e, a, {
      source_name: src.name, allow_submit: src.tier === 'full_api' && (src.allow_submit === true || src.allow_submit === 'true'), package_url: pkgUrl,
    });
    if (prop.bid_amount) message.embeds[0].fields.push({ name: 'Suggested bid', value: `${prop.bid_amount} ${prop.bid_currency}${prop.bid_period_days ? ` · ${prop.bid_period_days} days` : ''}`, inline: true });
    return [{
      json: {
        message,
        approval: {
          approval_id: a.approval_id, posting_key: p.posting_key, proposal_id: prop.proposal_id, discord_message_id: '', discord_channel_id: S.discord_channel_review,
          action: '', status: 'pending', nonce: a.nonce, decided_by: '', decided_at: null,
          expires_at: new Date(Date.now() + ttl * 3600000).toISOString(), snooze_until: null,
        },
      },
    }];
  });
  w.discord('Post to #job-review', SETTING('discord_channel_review'), '$json.message');
  w.code('Approval row', [], async function () {
    const a = $('Approval & review message').first().json.approval;
    return [{ json: { row: { ...a, discord_message_id: String($input.first().json.id || '') } } }];
  });
  w.dtUpsert('Save approval', 'approvals', 'approval_id', '$json.row');
  w.dtUpdate('Mark in review', 'postings', 'posting_key', "={{ $('Get posting').first().json.posting_key }}",
    "({ status: 'in_review', updated_at: new Date().toISOString() })", ['status', 'updated_at']);

  w.chain('When called', 'Get settings', 'Get posting', 'Get source', 'Get prior proposals', 'Evaluate request', 'OpenClaw evaluate', 'Validate evaluation', 'Valid?');
  w.connect('Valid?', 'Save evaluation', 0);
  w.connect('Valid?', 'OpenClaw evaluate (retry)', 1);
  w.chain('OpenClaw evaluate (retry)', 'Validate retry', 'Valid after retry?');
  w.connect('Valid after retry?', 'Save evaluation', 0);
  w.connect('Valid after retry?', 'Mark posting error', 1);
  w.connect('Mark posting error', 'Alert #job-ops');
  w.chain('Save evaluation', 'Route by score', 'Update posting status', 'Above threshold?');
  w.connect('Above threshold?', 'Post to #job-feed', 0);
  w.chain('Post to #job-feed', 'Package request', 'OpenClaw generate package', 'Validate & render package', 'Package valid?');
  w.connect('Package valid?', 'Package files', 0);
  w.connect('Package valid?', 'Mark posting error', 1);
  w.chain('Package files', 'Write package files', 'Proposal row', 'Save proposal', 'Approval & review message', 'Post to #job-review', 'Approval row', 'Save approval', 'Mark in review');
  workflows.push(w);
}

// ============================================================================
// 50-discord-interactions
// ============================================================================
{
  const w = new Workflow('50-discord-interactions', '50 Discord interactions');
  w.add('Discord webhook', 'n8n-nodes-base.webhook', 2, { httpMethod: 'POST', path: 'discord/interactions', responseMode: 'responseNode', options: { rawBody: true } }, { webhookId: 'discord-interactions' });
  w.code('Capture raw body', [], async function () {
    let raw;
    try {
      raw = await this.helpers.getBinaryDataBuffer(0, 'data');
    } catch (e) {
      raw = Buffer.from(JSON.stringify($input.first().json.body || {}));
    }
    return [{ json: { headers: $input.first().json.headers, raw_b64: raw.toString('base64') } }];
  });
  w.dtGet('Get settings', 'settings', [], { executeOnce: true });
  w.code('Verify & parse', ['discord-verify', 'leads'], async function () {
    const S = Object.fromEntries($('Get settings').all().map((i) => [i.json.setting_key, String(i.json.value ?? '')]));
    const c = $('Capture raw body').first().json;
    const raw = Buffer.from(c.raw_b64, 'base64');
    const h = c.headers || {};
    const ok = verifyDiscordSignature(S.discord_public_key, h['x-signature-ed25519'], h['x-signature-timestamp'], raw);
    if (!ok) return [{ json: { route: 'invalid', status: 401, response: { error: 'invalid request signature' } } }];
    const i = JSON.parse(raw.toString('utf8'));
    if (i.type === 1) return [{ json: { route: 'ping', status: 200, response: { type: 1 } } }];
    const user = (i.member && i.member.user) || i.user || {};
    const approvers = String(S.discord_approver_ids || '').split(',').map((x) => x.trim()).filter(Boolean);
    const ephemeral = (content) => ({ type: 4, data: { content, flags: 64, allowed_mentions: { parse: [] } } });
    const allowed = approvers.includes(String(user.id)) || hasRole(user.id, S.discord_owner_ids);
    if (!allowed) return [{ json: { route: 'denied', status: 200, response: ephemeral('You are not authorized to act on job approvals.') } }];
    // Lead-research commands and buttons are decided by workflow 70 (same verification above).
    const interaction = { id: i.id, guild_id: i.guild_id || '', channel_id: i.channel_id || (i.channel && i.channel.id) || '', data: i.data };
    if (i.type === 2 && RESEARCH_COMMANDS.includes(i.data && i.data.name)) return [{ json: { route: 'research', kind: 'command', interaction, user_id: String(user.id) } }];
    if (i.type === 3) {
      const rp = parseCustomId(i.data && i.data.custom_id);
      if (rp && RESEARCH_ACTIONS.includes(rp.action)) return [{ json: { route: 'research', kind: 'component', parsed: rp, interaction, user_id: String(user.id) } }];
    }
    if (i.type === 2) {
      const opts = Object.fromEntries(((i.data && i.data.options) || []).map((o) => [o.name, o.value]));
      if (i.data.name === 'addjob' && /^https:\/\//.test(opts.url || '')) {
        const now = new Date().toISOString();
        const raw_postings = [{
          kind: 'raw_posting', source_id: 'manual', external_id: '', url: opts.url,
          raw_payload: JSON.stringify({ source_id: 'manual', url: opts.url, title: String(opts.title || opts.notes || opts.url).slice(0, 200), description: String(opts.notes || '') }), fetched_at: now,
        }];
        return [{ json: { route: 'command', status: 200, response: ephemeral(`Queued ${opts.url} for evaluation.`), raw_postings } }];
      }
      return [{ json: { route: 'denied', status: 200, response: ephemeral(`Command /${i.data.name} is not available yet.`) } }];
    }
    if (i.type === 3) {
      const parsed = parseCustomId(i.data && i.data.custom_id);
      if (!parsed) return [{ json: { route: 'denied', status: 200, response: ephemeral('Unknown action.') } }];
      return [{ json: { route: 'component', parsed, user_id: String(user.id), approvers } }];
    }
    return [{ json: { route: 'denied', status: 200, response: ephemeral('Unsupported interaction.') } }];
  });
  const r = (v) => ({ conditions: { options: { caseSensitive: true, typeValidation: 'strict' }, combinator: 'and', conditions: [{ leftValue: '={{ $json.route }}', rightValue: v, operator: { type: 'string', operation: 'equals' } }] }, renameOutput: true, outputKey: v });
  w.add('Route', 'n8n-nodes-base.switch', 3, { rules: { values: ['component', 'command', 'research'].map(r) }, options: { fallbackOutput: 'extra' } });
  const respond = (name, lane) => w.add(name, 'n8n-nodes-base.respondToWebhook', 1.1, { respondWith: 'json', responseBody: '={{ JSON.stringify($json.response) }}', options: { responseCode: '={{ $json.status || 200 }}' } }, { lane });
  respond('Respond (simple)', 3);
  respond('Respond (command)', 2);
  w.execWf('Queue manual job', '30-normalize-dedupe', { wait: false }, { lane: 2 });
  w.execWf('Research commands', '70-research-commands', { wait: true }, { lane: 4 });
  respond('Respond (research)', 4);
  w.dtGet('Get approval', 'approvals', [['approval_id', 'eq', '={{ $json.parsed.approval_id }}']], { lane: 0 });
  w.dtGet('Get proposal', 'proposals', [['proposal_id', 'eq', '={{ $json.proposal_id }}']], { lane: 0 });
  w.add('Read proposal text', 'n8n-nodes-base.readWriteFile', 1, { operation: 'read', fileSelector: "={{ $json.proposal_text_path || '/nonexistent' }}", options: {} }, { lane: 0, alwaysOutputData: true, onError: 'continueRegularOutput' });
  w.add('Extract text', 'n8n-nodes-base.extractFromFile', 1, { operation: 'text', options: {} }, { lane: 0, alwaysOutputData: true, onError: 'continueRegularOutput' });
  w.code('Decide action', ['discord-verify'], async function () {
    const crypto = require('crypto');
    const v = $('Verify & parse').first().json;
    const approval = $('Get approval').all().map((i) => i.json).find((a) => a.approval_id === v.parsed.approval_id) || null;
    const proposal = $('Get proposal').all().map((i) => i.json).find((p) => p.proposal_id) || {};
    const proposalText = String(($input.first() && $input.first().json.data) || '');
    const now = new Date().toISOString();
    const ephemeral = (content, components) => ({ type: 4, data: { content, flags: 64, components: components || [], allowed_mentions: { parse: [] } } });
    const update = (content) => ({ type: 7, data: { content, components: [], allowed_mentions: { parse: [] } } });
    const err = checkApproval(approval, v.parsed, v.user_id, v.approvers, now);
    if (err) return [{ json: { response: ephemeral(`Cannot act on this item: ${err}.`), next: 'none', approval_update: null, posting_update: null } }];
    const keep = { status: approval.status, action: approval.action, nonce: approval.nonce, decided_by: approval.decided_by, decided_at: approval.decided_at || null, snooze_until: approval.snooze_until || null };
    const decided = (status, action) => ({ ...keep, status, action, nonce: crypto.randomBytes(9).toString('hex'), decided_by: v.user_id, decided_at: now });
    const who = `<@${v.user_id}>`;
    switch (v.parsed.action) {
      case 'submit': {
        const bid = proposal.bid_amount ? `\n**Bid:** ${proposal.bid_amount} ${proposal.bid_currency}${proposal.bid_period_days ? ` · ${proposal.bid_period_days} days` : ''}` : '';
        const preview = `**This exact proposal will be submitted:**${bid}\n>>> ${proposalText.slice(0, 1600) || '(proposal file not found)'}`;
        const confirm = [{ type: 1, components: [{ type: 2, style: 4, label: 'Confirm submit', custom_id: buildCustomId('confirm_submit', approval.approval_id, approval.nonce) }] }];
        return [{ json: { response: ephemeral(preview, proposalText ? confirm : []), next: 'none', approval_update: null, posting_update: null } }];
      }
      case 'confirm_submit':
        return [{ json: { response: update(`:hourglass: Submitting — approved by ${who}.`), next: 'execute', approval_update: decided('approved', 'submit'), posting_update: { status: 'approved', status_reason: '', updated_at: now } } }];
      case 'retry':
        return [{ json: { response: ephemeral(':repeat: Retrying submission.'), next: 'execute', approval_update: decided('approved', 'submit'), posting_update: { status: 'approved', status_reason: 'retry', updated_at: now } } }];
      case 'mark_applied':
        return [{ json: { response: update(`:white_check_mark: Marked as applied by ${who}.`), next: 'none', approval_update: decided('executed', 'open_link'), posting_update: { status: 'applied_manually', status_reason: '', updated_at: now } } }];
      case 'reject':
        return [{ json: { response: update(`:x: Rejected by ${who}.`), next: 'none', approval_update: decided('rejected', 'reject'), posting_update: { status: 'rejected', status_reason: `rejected_by:${v.user_id}`, updated_at: now } } }];
      case 'snooze':
        return [{ json: { response: update(`:zzz: Snoozed for 24 h by ${who}.`), next: 'none', approval_update: { ...keep, action: 'snooze', snooze_until: new Date(Date.now() + 86400000).toISOString() }, posting_update: null } }];
      case 'regenerate':
        return [{ json: { response: update(`:arrows_counterclockwise: Regenerating — requested by ${who}.`), next: 'regenerate', approval_update: decided('expired', 'regenerate'), posting_update: { status: 'evaluating', status_reason: 'regenerate', updated_at: now } } }];
      default:
        return [{ json: { response: ephemeral('Unsupported action.'), next: 'none', approval_update: null, posting_update: null } }];
    }
  }, { lane: 0 });
  respond('Respond (component)', 0);
  const truthy = (expr) => ({ conditions: { options: { caseSensitive: true, typeValidation: 'loose' }, combinator: 'and', conditions: [{ leftValue: `={{ !!(${expr}) }}`, rightValue: true, operator: { type: 'boolean', operation: 'true', singleValue: true } }] }, options: {} });
  w.add('Approval change?', 'n8n-nodes-base.if', 2, truthy("$('Decide action').first().json.approval_update"));
  w.dtUpdate('Update approval', 'approvals', 'approval_id', "={{ $('Verify & parse').first().json.parsed.approval_id }}", "$('Decide action').first().json.approval_update",
    ['status', 'action', 'nonce', 'decided_by', 'decided_at', 'snooze_until'], { lane: 1 });
  w.add('Posting change?', 'n8n-nodes-base.if', 2, truthy("$('Decide action').first().json.posting_update"));
  w.dtUpdate('Update posting', 'postings', 'posting_key', "={{ $('Get approval').first().json.posting_key }}", "$('Decide action').first().json.posting_update",
    ['status', 'status_reason', 'updated_at'], { lane: 1 });
  const nx = (v) => ({ conditions: { options: { caseSensitive: true, typeValidation: 'strict' }, combinator: 'and', conditions: [{ leftValue: "={{ $('Decide action').first().json.next }}", rightValue: v, operator: { type: 'string', operation: 'equals' } }] }, renameOutput: true, outputKey: v });
  w.add('Next step', 'n8n-nodes-base.switch', 3, { rules: { values: ['execute', 'regenerate'].map(nx) }, options: {} });
  w.code('Execute input', [], async function () {
    return [{ json: { approval_id: $('Verify & parse').first().json.parsed.approval_id } }];
  }, { lane: 1 });
  w.execWf('Execute action', '60-execute-action', { wait: false }, { lane: 1 });
  w.code('Regenerate input', [], async function () {
    return [{ json: { posting_key: $('Get approval').first().json.posting_key, regenerate: true } }];
  }, { lane: 2 });
  w.execWf('Regenerate package', '40-evaluate-generate', { wait: false }, { lane: 2 });

  w.chain('Discord webhook', 'Capture raw body', 'Get settings', 'Verify & parse', 'Route');
  w.connect('Route', 'Get approval', 0);
  w.connect('Route', 'Respond (command)', 1);
  w.connect('Route', 'Research commands', 2);
  w.connect('Route', 'Respond (simple)', 3);
  w.chain('Research commands', 'Respond (research)');
  w.chain('Respond (command)', 'Queue manual job');
  w.chain('Get approval', 'Get proposal', 'Read proposal text', 'Extract text', 'Decide action', 'Respond (component)', 'Approval change?');
  w.connect('Approval change?', 'Update approval', 0);
  w.connect('Approval change?', 'Posting change?', 1);
  w.connect('Update approval', 'Posting change?');
  w.connect('Posting change?', 'Update posting', 0);
  w.connect('Posting change?', 'Next step', 1);
  w.connect('Update posting', 'Next step');
  w.connect('Next step', 'Execute input', 0);
  w.connect('Next step', 'Regenerate input', 1);
  w.chain('Execute input', 'Execute action');
  w.chain('Regenerate input', 'Regenerate package');
  workflows.push(w);
}

// ============================================================================
// 60-execute-action (guarded external writes)
// ============================================================================
{
  const w = new Workflow('60-execute-action', '60 Execute approved action');
  w.add('When called', 'n8n-nodes-base.executeWorkflowTrigger', 1.1, { inputSource: 'passthrough' });
  w.dtGet('Get settings', 'settings', [], { executeOnce: true });
  w.dtGet('Get approval', 'approvals', [['approval_id', 'eq', "={{ $('When called').first().json.approval_id }}"]], { executeOnce: true });
  w.dtGet('Get posting', 'postings', [['posting_key', 'eq', "={{ $('Get approval').first().json.posting_key }}"]], { executeOnce: true });
  w.dtGet('Get source', 'sources', [['source_id', 'eq', "={{ $('Get posting').first().json.source_id }}"]], { executeOnce: true });
  w.dtGet('Get proposal', 'proposals', [['proposal_id', 'eq', "={{ $('Get approval').first().json.proposal_id }}"]], { executeOnce: true });
  w.dtGet('Get prior actions', 'actions_log', [['approval_id', 'eq', "={{ $('When called').first().json.approval_id }}"]], { executeOnce: true });
  w.add('Read proposal text', 'n8n-nodes-base.readWriteFile', 1, { operation: 'read', fileSelector: "={{ $('Get proposal').first().json.proposal_text_path || '/nonexistent' }}", options: {} }, { executeOnce: true, alwaysOutputData: true, onError: 'continueRegularOutput' });
  w.add('Extract text', 'n8n-nodes-base.extractFromFile', 1, { operation: 'text', options: {} }, { alwaysOutputData: true, onError: 'continueRegularOutput' });
  w.code('Guard', ['hash'], async function () {
    const S = Object.fromEntries($('Get settings').all().map((i) => [i.json.setting_key, String(i.json.value ?? '')]));
    const approval = $('Get approval').first().json;
    const posting = $('Get posting').first().json;
    const source = $('Get source').first().json;
    const proposal = $('Get proposal').first().json;
    const text = String(($input.first() && $input.first().json.data) || '');
    const prior = $('Get prior actions').all().map((i) => i.json).filter((a) => a.action_id);
    const block = (reason) => [{ json: { route: 'blocked', reason } }];
    // Defence in depth: never trust the caller.
    if (S.system_paused === 'true') return block('system_paused');
    if (!approval.approval_id) return block('approval_not_found');
    if (approval.status !== 'approved' || approval.action !== 'submit') return block(`approval_status:${approval.status}/${approval.action}`);
    if (approval.expires_at && new Date(approval.expires_at) < new Date()) return block('approval_expired');
    if (!String(S.discord_approver_ids || '').split(',').map((x) => x.trim()).includes(String(approval.decided_by))) return block('approver_not_allowlisted');
    if (source.tier !== 'full_api' || !(source.allow_submit === true || source.allow_submit === 'true')) return block('source_submit_not_allowed');
    if (prior.some((a) => a.result === 'success' && !a.dry_run)) return block('already_executed');
    if (!text || proposal.posting_key !== posting.posting_key) return block('proposal_missing_or_mismatched');

    let request = null;
    if (source.source_id === 'freelancer') {
      if (!proposal.bid_amount || !proposal.bid_period_days) return block('bid_amount_or_period_missing');
      request = {
        endpoint: 'https://www.freelancer.com/api/projects/0.1/bids/',
        body: {
          project_id: Number(posting.external_id), bidder_id: Number(S.freelancer_bidder_id), amount: Number(proposal.bid_amount),
          period: Number(proposal.bid_period_days), milestone_percentage: 100, description: text.slice(0, 1500),
        },
      };
    } else {
      // Upwork / Fiverr submission is added once API access and scopes are approved (Phase 3/4).
      return block(`submit_not_implemented:${source.source_id}`);
    }
    const dry = String(S.dry_run_submissions || 'true') !== 'false';
    return [{ json: { route: dry ? 'dry_run' : source.source_id, request, request_hash: sha256(JSON.stringify(request.body)) } }];
  });
  const rr = (v) => ({ conditions: { options: { caseSensitive: true, typeValidation: 'strict' }, combinator: 'and', conditions: [{ leftValue: '={{ $json.route }}', rightValue: v, operator: { type: 'string', operation: 'equals' } }] }, renameOutput: true, outputKey: v });
  w.add('Route', 'n8n-nodes-base.switch', 3, { rules: { values: ['freelancer', 'dry_run', 'blocked'].map(rr) }, options: {} });
  w.http('Freelancer: create bid', { method: 'POST', url: '={{ $json.request.endpoint }}', cred: CRED.freelancer, jsonBody: '={{ JSON.stringify($json.request.body) }}', options: { response: { response: { fullResponse: true, neverError: true } } } },
    { retryOnFail: false, onError: 'continueRegularOutput' });
  w.code('Result', [], async function () {
    const g = $('Guard').first().json;
    const a = $('Get approval').first().json;
    const p = $('Get posting').first().json;
    const res = $input.first().json;
    const now = new Date().toISOString();
    let result;
    let code = 0;
    let error = '';
    let dry = false;
    if (g.route === 'blocked') {
      result = 'failure';
      error = g.reason;
    } else if (g.route === 'dry_run') {
      result = 'success';
      dry = true;
    } else {
      code = Number(res.statusCode || 0);
      result = code >= 200 && code < 300 ? 'success' : 'failure';
      error = result === 'success' ? '' : JSON.stringify(res.body || res.error || {}).slice(0, 500);
    }
    const ok = result === 'success';
    return [{
      json: {
        log: { action_id: `${a.approval_id}:${Date.now()}`, approval_id: a.approval_id, posting_key: p.posting_key, source_id: p.source_id, endpoint: g.request ? g.request.endpoint : '', request_hash: g.request_hash || '', response_code: code, result, error, dry_run: dry, executed_at: now },
        approval_update: { status: ok && !dry ? 'executed' : ok ? 'approved' : 'failed' },
        posting_update: { status: ok && !dry ? 'submitted' : p.status, status_reason: dry ? 'dry_run' : error.slice(0, 300), updated_at: now },
        discord: {
          content: `${ok ? (dry ? ':test_tube: DRY RUN' : ':rocket: Submitted') : ':x: Submission failed'} — **${p.title}** (${p.source_id})${error ? `\nReason: ${error.slice(0, 300)}` : ''}\n<${p.url}>`,
          components: ok ? [] : [{ type: 1, components: [{ type: 2, style: 1, label: 'Retry', custom_id: `act:retry:${a.approval_id}:${a.nonce}` }] }],
          allowed_mentions: { parse: [] },
        },
      },
    }];
  });
  w.dtInsert('Log action', 'actions_log', "$('Result').first().json.log");
  w.dtUpdate('Update approval', 'approvals', 'approval_id', "={{ $('Get approval').first().json.approval_id }}", "$('Result').first().json.approval_update", ['status']);
  w.dtUpdate('Update posting', 'postings', 'posting_key', "={{ $('Get posting').first().json.posting_key }}", "$('Result').first().json.posting_update", ['status', 'status_reason', 'updated_at']);
  w.discord('Post to #job-actions', SETTING('discord_channel_actions'), "$('Result').first().json.discord");

  w.chain('When called', 'Get settings', 'Get approval', 'Get posting', 'Get source', 'Get proposal', 'Get prior actions', 'Read proposal text', 'Extract text', 'Guard', 'Route');
  w.connect('Route', 'Freelancer: create bid', 0);
  w.connect('Route', 'Result', 1);
  w.connect('Route', 'Result', 2);
  w.connect('Freelancer: create bid', 'Result');
  w.chain('Result', 'Log action', 'Update approval', 'Update posting', 'Post to #job-actions');
  workflows.push(w);
}

// ============================================================================
// 90-retention
// ============================================================================
{
  const w = new Workflow('90-retention', '90 Retention & expiry');
  w.add('Daily 02:40', 'n8n-nodes-base.scheduleTrigger', 1.2, { rule: { interval: [{ field: 'days', triggerAtHour: 2, triggerAtMinute: 40 }] } });
  w.dtGet('Get settings', 'settings', [], { executeOnce: true });
  w.dtGet('Get stale postings', 'postings', [['updated_at', 'lt', '={{ new Date(Date.now() - 30 * 86400000).toISOString() }}']], { executeOnce: true });
  w.code('Archive batch', [], async function () {
    const rows = $('Get stale postings').all().map((i) => i.json).filter((r) => ['filtered', 'duplicate', 'expired', 'rejected'].includes(r.status));
    const day = new Date().toISOString().slice(0, 10);
    const path = `/data/artifacts/archive/${day}/postings.jsonl`;
    const buf = Buffer.from(rows.map((r) => JSON.stringify(r)).join('\n') + (rows.length ? '\n' : ''), 'utf8');
    return [{ json: { path, count: rows.length, keys: rows.map((r) => r.posting_key) }, binary: { data: await this.helpers.prepareBinaryData(buf, 'postings.jsonl', 'application/x-ndjson') } }];
  });
  w.add('Write archive', 'n8n-nodes-base.readWriteFile', 1, { operation: 'write', fileName: '={{ $json.path }}', dataPropertyName: 'data', options: { append: true } });
  w.code('Keys to delete', [], async function () {
    return $('Archive batch').first().json.keys.map((posting_key) => ({ json: { posting_key } }));
  }, { alwaysOutputData: false });
  w.dtDelete('Delete archived postings', 'postings', [['posting_key', 'eq', '={{ $json.posting_key }}']]);
  w.dtDelete('Delete old runs', 'runs', [['started_at', 'lt', '={{ new Date(Date.now() - 14 * 86400000).toISOString() }}']], { executeOnce: true, alwaysOutputData: true });
  w.dtDelete('Delete old email records', 'email_messages', [['received_at', 'lt', '={{ new Date(Date.now() - 90 * 86400000).toISOString() }}']], { executeOnce: true, alwaysOutputData: true });
  // Lead research (doc 11 §14): reports, leads and their evidence past retention_until (settings.lead_retention_days).
  // Leads that reached approved/brief/outreach stages are kept until a person decides otherwise.
  w.dtDelete('Delete expired research reports', 'research_reports', [['retention_until', 'lt', '={{ new Date().toISOString() }}']], { executeOnce: true, alwaysOutputData: true });
  w.dtGet('Get expired leads', 'leads', [['retention_until', 'lt', '={{ new Date().toISOString() }}']], { executeOnce: true });
  w.code('Expired lead ids', [], async function () {
    const keep = ['approved', 'brief_building', 'brief_ready', 'brief_approved'];
    return $('Get expired leads').all().map((i) => i.json).filter((l) => l.lead_id && !keep.includes(l.status)).map((l) => ({ json: { lead_id: l.lead_id } }));
  });
  w.dtDelete('Delete expired lead evidence', 'lead_evidence', [['lead_id', 'eq', '={{ $json.lead_id }}']], { alwaysOutputData: false });
  w.dtDelete('Delete expired leads', 'leads', [['lead_id', 'eq', "={{ $('Expired lead ids').item.json.lead_id }}"]]);
  w.dtGet('Get pending approvals', 'approvals', [['status', 'eq', 'pending']], { executeOnce: true });
  w.code('Expired approvals', [], async function () {
    const now = new Date();
    return $('Get pending approvals').all().map((i) => i.json)
      .filter((a) => a.approval_id && a.expires_at && new Date(a.expires_at) < now)
      .map((a) => ({ json: { approval_id: a.approval_id, row: { status: 'expired' } } }));
  });
  w.dtUpdate('Expire approvals', 'approvals', 'approval_id', '={{ $json.approval_id }}', '$json.row', ['status']);
  w.code('Summary', [], async function () {
    const archived = $('Archive batch').first().json.count;
    const expired = $('Expired approvals').all().length;
    return [{ json: { discord: { content: `:broom: Retention: archived ${archived} postings, expired ${expired} approvals. Old runs (14 d), email records (90 d) and research data past retention pruned. Data Table size: check Settings → Data tables (alert at 70 %).`, allowed_mentions: { parse: [] } } } }];
  }, { executeOnce: true });
  w.discord('Post to #job-ops', SETTING('discord_channel_ops'), "$json.discord");

  w.chain('Daily 02:40', 'Get settings', 'Get stale postings', 'Archive batch', 'Write archive', 'Keys to delete', 'Delete archived postings');
  w.chain('Write archive', 'Delete old runs', 'Delete old email records', 'Get pending approvals', 'Expired approvals', 'Expire approvals');
  w.connect('Get pending approvals', 'Summary');
  w.chain('Delete old email records', 'Delete expired research reports', 'Get expired leads', 'Expired lead ids', 'Delete expired lead evidence', 'Delete expired leads');
  w.chain('Summary', 'Post to #job-ops');
  workflows.push(w);
}

// ============================================================================
// 70–77 lead research (docs/architecture/11-lead-research.md)
// ============================================================================
workflows.push(...buildResearchWorkflows({ Workflow, CRED, schema, prompt, PROFILE, OC_CHAT, SETTING, TABLE_KEYS }));

// ----------------------------------------------------------------------------
mkdirSync(OUT, { recursive: true });
for (const w of workflows) {
  writeFileSync(join(OUT, `${w.file}.json`), JSON.stringify(w.toJSON(), null, 2) + '\n');
}
console.log(`Wrote ${workflows.length} workflows to n8n/workflows/`);
