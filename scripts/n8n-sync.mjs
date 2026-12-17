#!/usr/bin/env node
// Creates Data Tables + seeds, imports/updates workflows, and links workflow IDs via the n8n public API.
// Paths verified against the n8n 2.50 public API (openapi: /data-tables, /data-tables/{id}/rows[/upsert], /workflows).
//
// Usage:
//   N8N_API_URL=https://jobs.example.com/api/v1 N8N_API_KEY=... node scripts/n8n-sync.mjs [--tables] [--workflows] [--dry-run]
//   (no flags = both). The API key is created in n8n: Settings → n8n API. It is read from the environment only.
//
// Idempotent: existing tables/rows/workflows are matched by name/key and updated, never duplicated.
// Credentials are NOT created here: add them in the n8n UI, then open each workflow once to select them.
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { ROOT } from './lib/wf.mjs';

const args = new Set(process.argv.slice(2));
const DRY = args.has('--dry-run');
const doTables = args.has('--tables') || (!args.has('--workflows'));
const doWorkflows = args.has('--workflows') || (!args.has('--tables'));
const API = (process.env.N8N_API_URL || '').replace(/\/$/, '');
const KEY = process.env.N8N_API_KEY || '';
const IDS_FILE = process.env.N8N_IDS_FILE || join(ROOT, 'config', 'n8n-ids.local.json');

if (!DRY && (!API || !KEY)) {
  console.error('Set N8N_API_URL (…/api/v1) and N8N_API_KEY, or pass --dry-run.');
  process.exit(2);
}

async function api(method, path, body) {
  if (DRY) {
    console.log(`[dry-run] ${method} ${path}${body ? ` (${JSON.stringify(body).length} bytes)` : ''}`);
    return method === 'GET' ? { data: [] } : { id: `dry_${path}` };
  }
  const res = await fetch(`${API}${path}`, {
    method,
    headers: { 'X-N8N-API-KEY': KEY, 'Content-Type': 'application/json', Accept: 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path} → ${res.status}: ${text.slice(0, 500)}`);
  return text ? JSON.parse(text) : {};
}

async function listAll(path) {
  const out = [];
  let cursor = '';
  do {
    const sep = path.includes('?') ? '&' : '?';
    const page = await api('GET', `${path}${sep}limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
    out.push(...(page.data || []));
    cursor = page.nextCursor || '';
  } while (cursor && !DRY);
  return out;
}

function parseCsv(text) {
  const rows = [];
  for (const line of text.trim().split(/\r?\n/)) {
    const cells = [];
    let cur = '';
    let q = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (q) {
        if (ch === '"' && line[i + 1] === '"') { cur += '"'; i++; } else if (ch === '"') q = false; else cur += ch;
      } else if (ch === '"') q = true;
      else if (ch === ',') { cells.push(cur); cur = ''; } else cur += ch;
    }
    cells.push(cur);
    rows.push(cells);
  }
  const [head, ...body] = rows;
  return body.map((r) => Object.fromEntries(head.map((h, i) => [h, r[i] ?? ''])));
}

function coerce(row, columns) {
  const out = {};
  for (const [k, v] of Object.entries(row)) {
    const t = columns[k];
    if (!t) continue;
    if (v === '' || v === null || v === undefined) { if (t === 'string') out[k] = ''; continue; }
    if (t === 'number') out[k] = Number(v);
    else if (t === 'boolean') out[k] = v === true || v === 'true';
    else out[k] = String(v);
  }
  return out;
}

const ids = (() => { try { return JSON.parse(readFileSync(IDS_FILE, 'utf8')); } catch { return { tables: {}, workflows: {} }; } })();

async function syncTables() {
  const def = JSON.parse(readFileSync(join(ROOT, 'config', 'data-tables.json'), 'utf8'));
  const existing = await listAll('/data-tables');
  for (const t of def.tables) {
    let table = existing.find((x) => x.name === t.name);
    if (!table) {
      table = await api('POST', '/data-tables', { name: t.name, columns: Object.entries(t.columns).map(([name, type]) => ({ name, type })) });
      console.log(`+ table ${t.name}`);
    } else {
      const have = new Set((table.columns || []).map((c) => c.name));
      for (const [name, type] of Object.entries(t.columns)) {
        if (!have.has(name)) {
          await api('POST', `/data-tables/${table.id}/columns`, { name, type });
          console.log(`+ column ${t.name}.${name}`);
        }
      }
      console.log(`= table ${t.name}`);
    }
    ids.tables[t.name] = table.id;
    if (!t.seed) continue;
    const raw = readFileSync(join(ROOT, 'config', t.seed), 'utf8');
    const rows = t.seed.endsWith('.json') ? JSON.parse(raw).map((r) => ({ enabled: true, ...r })) : parseCsv(raw);
    for (const r of rows) {
      const data = coerce(r, t.columns);
      // Never overwrite operator-managed state on re-sync: only insert missing seed rows.
      const filter = JSON.stringify({ type: 'and', filters: [{ columnName: t.key, condition: 'eq', value: data[t.key] }] });
      const found = await api('GET', `/data-tables/${table.id}/rows?limit=1&filter=${encodeURIComponent(filter)}`);
      if ((found.data || []).length) continue;
      await api('POST', `/data-tables/${table.id}/rows`, { data: [data], returnType: 'count' });
    }
    console.log(`  seeded ${t.name} (${rows.length} rows checked)`);
  }
}

async function resolveCredentials() {
  // Fill credential IDs by name so imported nodes are wired without opening each workflow.
  if (DRY) return;
  try {
    const creds = await listAll('/credentials');
    ids.credentials = Object.fromEntries(creds.map((c) => [c.name, c.id]));
    console.log(`  resolved ${creds.length} credentials by name`);
  } catch (e) {
    console.warn(`! could not list credentials (API key needs credential:list): ${e.message.slice(0, 120)}`);
  }
}

async function upsertWorkflows() {
  const dir = join(ROOT, 'n8n', 'workflows');
  const files = readFileSync(join(ROOT, 'config', 'workflow-order.txt'), 'utf8').split('\n').map((s) => s.trim()).filter(Boolean);
  const existing = await listAll('/workflows');
  for (const f of files) {
    const wf = JSON.parse(readFileSync(join(dir, `${f}.json`), 'utf8'));
    const body = { name: wf.name, nodes: wf.nodes, connections: wf.connections, settings: wf.settings };
    const found = existing.find((x) => x.name === wf.name);
    if (found) {
      await api('PUT', `/workflows/${found.id}`, body);
      ids.workflows[f] = found.id;
      console.log(`= workflow ${wf.name}`);
    } else {
      const created = await api('POST', '/workflows', body);
      ids.workflows[f] = created.id;
      existing.push({ id: created.id, name: wf.name });
      console.log(`+ workflow ${wf.name}`);
    }
  }
}

async function linkAdapters() {
  const tableId = ids.tables.sources;
  if (!tableId) return;
  const rows = parseCsv(readFileSync(join(ROOT, 'config', 'seed', 'sources.csv'), 'utf8'));
  for (const r of rows) {
    const id = ids.workflows[r.adapter_workflow];
    if (!id) continue;
    await api('PATCH', `/data-tables/${tableId}/rows/update`, {
      filter: { type: 'and', filters: [{ columnName: 'source_id', condition: 'eq', value: r.source_id }] },
      data: { adapter_workflow_id: id },
    });
  }
  console.log('  linked adapter_workflow_id in sources');
}

if (doTables) await syncTables();
if (doWorkflows) {
  // Pass 1: create/update to learn IDs. Pass 2: rebuild with IDs (sub-workflow + error-workflow refs) and update.
  const build = (idsFile) => execFileSync(process.execPath, [join(ROOT, 'scripts', 'build-workflows.mjs')], { env: { ...process.env, N8N_IDS_FILE: idsFile }, stdio: 'inherit' });
  ids.errorWorkflowPublished = false;
  if (!DRY) writeFileSync(IDS_FILE, JSON.stringify(ids, null, 2));
  await resolveCredentials();
  build(DRY ? '/nonexistent' : IDS_FILE);
  await upsertWorkflows();
  // n8n 2.x rejects an errorWorkflow that has no published version, and publishing needs its credential.
  if (!DRY && ids.workflows['00-error-handler']) {
    try {
      await api('POST', `/workflows/${ids.workflows['00-error-handler']}/publish`, {});
      ids.errorWorkflowPublished = true;
    } catch (e) {
      console.warn(`! 00 Error handler not published yet (${e.message.split(': ').pop().slice(0, 120)}).\n  Create the Discord credential, then re-run this script to link it as every workflow's error workflow.`);
    }
  }
  if (!DRY) writeFileSync(IDS_FILE, JSON.stringify(ids, null, 2));
  build(DRY ? '/nonexistent' : IDS_FILE);
  try {
    await upsertWorkflows();
  } finally {
    build('/nonexistent'); // restore committed (ID-free) workflow files
  }
  await linkAdapters();
}
if (!DRY) writeFileSync(IDS_FILE, JSON.stringify(ids, null, 2));
console.log(DRY ? 'Dry run complete.' : `Done. IDs saved to ${IDS_FILE} (git-ignored). Next: add credentials in n8n, open each workflow to select them, then publish.`);
