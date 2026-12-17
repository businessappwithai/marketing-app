// Helpers to build importable n8n workflow JSON.
// Node parameter shapes follow n8n 1.x node versions noted below. After import, open each workflow
// once in the editor to confirm credentials / Data Tables / sub-workflows resolved (see docs/architecture/09).
import { createHash } from 'node:crypto';
import { readFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const CODE_DIR = join(ROOT, 'n8n', 'code');

// ---------- ids (optional, produced by scripts/n8n-sync.mjs) ----------
const IDS_FILE = process.env.N8N_IDS_FILE || join(ROOT, 'config', 'n8n-ids.local.json');
export const ids = existsSync(IDS_FILE) ? JSON.parse(readFileSync(IDS_FILE, 'utf8')) : { tables: {}, workflows: {} };
ids.tables ||= {};
ids.workflows ||= {};

// ---------- shared code regions ----------
export const SHARED_FILES = {
  hash: 'hash.js',
  'canonicalize-url': 'canonicalize-url.js',
  text: 'text.js',
  posting: 'posting.js',
  'normalize-himalayas': 'normalize/himalayas.js',
  'normalize-greenhouse': 'normalize/greenhouse.js',
  'normalize-lever': 'normalize/lever.js',
  'normalize-feeds': 'normalize/feeds.js',
  prefilter: 'prefilter.js',
  'discord-verify': 'discord-verify.js',
  'discord-message': 'discord-message.js',
  'hmac-verify': 'hmac-verify.js',
  'schema-validate': 'schema-validate.js',
  'openclaw-chat': 'openclaw-chat.js',
  leads: 'leads.js',
  'alert-common': 'parsers/alert-common.js',
  'parser-linkedin': 'parsers/linkedin-alert.js',
  'parser-naukri': 'parsers/naukri-alert.js',
  'email-route': 'email-route.js',
};

export function sharedRegion(name) {
  const file = SHARED_FILES[name];
  if (!file) throw new Error(`unknown shared region ${name}`);
  const src = readFileSync(join(CODE_DIR, file), 'utf8');
  const begin = `// ---- BEGIN SHARED ${name} ----`;
  const end = `// ---- END SHARED ${name} ----`;
  const a = src.indexOf(begin);
  const b = src.indexOf(end);
  if (a < 0 || b < 0) throw new Error(`markers for ${name} not found in ${file}`);
  return src.slice(a, b + end.length);
}

export function sharedBlock(names) {
  return names.map(sharedRegion).join('\n\n');
}

export const SHARED_MARKER = '// @shared ';
export const GLUE_MARKER = '// ---- node logic ----';

function fnBody(fn) {
  const s = fn.toString();
  return s.slice(s.indexOf('{') + 1, s.lastIndexOf('}')).replace(/^\n/, '').replace(/\s+$/, '');
}

// ---------- workflow builder ----------
// Data Table node parameters verified against n8n-nodes-base 2.50.x (resource 'row'; operations get/insert/update/upsert/deleteRows;
// filters.conditions[{keyName, condition, keyValue}]; matchType allConditions|anyCondition; columns resource mapper).
export class Workflow {
  constructor(file, name, { errorWorkflow = true } = {}) {
    this.file = file;
    this.name = name;
    this.nodes = [];
    this.connections = {};
    this.settings = { executionOrder: 'v1', saveManualExecutions: true, callerPolicy: 'workflowsFromSameOwner' };
    // n8n 2.x only accepts a *published* error workflow; n8n-sync.mjs sets errorWorkflowPublished after publishing it.
    if (errorWorkflow && ids.errorWorkflowPublished && ids.workflows['00-error-handler']) this.settings.errorWorkflow = ids.workflows['00-error-handler'];
  }

  add(name, type, typeVersion, parameters, extra = {}) {
    if (this.nodes.some((n) => n.name === name)) throw new Error(`${this.file}: duplicate node ${name}`);
    const { lane = 0, ...rest } = extra;
    const id = createHash('sha1').update(`${this.file}/${name}`).digest('hex');
    const uuid = `${id.slice(0, 8)}-${id.slice(8, 12)}-${id.slice(12, 16)}-${id.slice(16, 20)}-${id.slice(20, 32)}`;
    this.nodes.push({ parameters, id: uuid, name, type, typeVersion, position: [this.nodes.length * 240, lane * 200], ...rest });
    return name;
  }

  connect(from, to, outIndex = 0, inIndex = 0) {
    const c = (this.connections[from] ||= { main: [] });
    while (c.main.length <= outIndex) c.main.push([]);
    c.main[outIndex].push({ node: to, type: 'main', index: inIndex });
    return to;
  }

  chain(...names) {
    for (let i = 0; i < names.length - 1; i++) this.connect(names[i], names[i + 1]);
    return names[names.length - 1];
  }

  toJSON() {
    return {
      name: this.name,
      nodes: this.nodes,
      connections: this.connections,
      settings: this.settings,
      pinData: {},
      meta: { templateCredsSetupCompleted: false, generatedBy: 'scripts/build-workflows.mjs' },
    };
  }

  // ---- node helpers ----
  code(name, shared, glue, extra = {}) {
    const { mode = 'runOnceForAllItems', inject = {}, ...rest } = extra;
    const header = `${SHARED_MARKER}${shared.join(' ')}\n// Generated: edit n8n/code/*.js or scripts/build-workflows.mjs, not this node.\n`;
    let logic = fnBody(glue);
    // Build-time constants: write __NAME__ in glue, pass { inject: { NAME: value } }.
    for (const [k, v] of Object.entries(inject)) logic = logic.split(`__${k}__`).join(JSON.stringify(v));
    if (/__[A-Z_]+__/.test(logic)) throw new Error(`${this.file}/${name}: un-injected placeholder ${logic.match(/__[A-Z_]+__/)[0]}`);
    const body = shared.length ? `${sharedBlock(shared)}\n\n${GLUE_MARKER}\n${logic}` : `${GLUE_MARKER}\n${logic}`;
    return this.add(name, 'n8n-nodes-base.code', 2, { mode, jsCode: header + body }, rest);
  }

  http(name, { method = 'GET', url, cred, query, headers, jsonBody, options = {} }, extra = {}) {
    const p = { method, url, options: { timeout: 30000, ...options } };
    const ex = { retryOnFail: true, maxTries: 3, waitBetweenTries: 5000, ...extra };
    if (cred && cred.predefined) {
      // n8n predefined credential type (e.g. googleApi service account with scopes set in the credential).
      p.authentication = 'predefinedCredentialType';
      p.nodeCredentialType = cred.type;
      ex.credentials = { [cred.type]: { id: ids.credentials?.[cred.name] || '', name: cred.name } };
    } else if (cred) {
      p.authentication = 'genericCredentialType';
      p.genericAuthType = cred.type;
      ex.credentials = { [cred.type]: { id: ids.credentials?.[cred.name] || '', name: cred.name } };
    } else {
      p.authentication = 'none';
    }
    if (query) {
      p.sendQuery = true;
      p.queryParameters = { parameters: Object.entries(query).map(([name, value]) => ({ name, value: String(value) })) };
    }
    const hdrs = { 'User-Agent': 'AppWithAI-JobPipeline/0.1 (+self-hosted n8n)', ...(headers || {}) };
    p.sendHeaders = true;
    p.headerParameters = { parameters: Object.entries(hdrs).map(([name, value]) => ({ name, value })) };
    if (jsonBody) {
      p.sendBody = true;
      p.contentType = 'json';
      p.specifyBody = 'json';
      p.jsonBody = jsonBody;
    }
    return this.add(name, 'n8n-nodes-base.httpRequest', 4.2, p, ex);
  }

  discord(name, channelExpr, bodyExpr, extra = {}) {
    return this.http(
      name,
      {
        method: 'POST',
        url: `=https://discord.com/api/v10/channels/{{ ${channelExpr} }}/messages`,
        cred: CRED.discord,
        jsonBody: `={{ JSON.stringify(${bodyExpr}) }}`,
      },
      extra,
    );
  }

  execWf(name, target, { wait = true, each = false, dynamicIdExpr } = {}, extra = {}) {
    const workflowId = dynamicIdExpr
      ? { __rl: true, mode: 'id', value: dynamicIdExpr }
      : ids.workflows[target]
        ? { __rl: true, mode: 'id', value: ids.workflows[target] }
        : { __rl: true, mode: 'list', value: '', cachedResultName: target };
    return this.add(
      name,
      'n8n-nodes-base.executeWorkflow',
      1.2,
      { source: 'database', workflowId, mode: each ? 'each' : 'once', options: { waitForSubWorkflow: wait } },
      extra,
    );
  }

  // ---- Data Table helpers (n8n-nodes-base.dataTable v1) ----
  dt(name, operation, table, params, extra = {}) {
    return this.add(name, 'n8n-nodes-base.dataTable', 1.1, { resource: 'row', operation, dataTableId: tableRef(table), ...params }, extra);
  }

  dtGet(name, table, conditions = [], extra = {}) {
    return this.dt(name, 'get', table, { ...filter(conditions), returnAll: true }, { alwaysOutputData: true, ...extra });
  }

  dtUpsert(name, table, key, rowExpr, extra = {}) {
    return this.dt(name, 'upsert', table, { ...filter([[key, 'eq', `={{ ${rowExpr}.${key} }}`]]), columns: mapColumns(table, rowExpr) }, extra);
  }

  dtInsert(name, table, rowExpr, extra = {}) {
    return this.dt(name, 'insert', table, { columns: mapColumns(table, rowExpr) }, extra);
  }

  dtUpdate(name, table, key, keyExpr, rowExpr, columns, extra = {}) {
    return this.dt(name, 'update', table, { ...filter([[key, 'eq', keyExpr]]), columns: mapColumns(table, rowExpr, columns) }, extra);
  }

  dtDelete(name, table, conditions, extra = {}) {
    return this.dt(name, 'deleteRows', table, filter(conditions), extra);
  }
}

// ---------- shared definitions ----------
export const CRED = {
  openclaw: { type: 'httpHeaderAuth', name: 'OpenClaw API' },
  discord: { type: 'httpHeaderAuth', name: 'Discord Bot (Authorization: Bot …)' },
  freelancer: { type: 'oAuth2Api', name: 'Freelancer.com OAuth2' },
  upwork: { type: 'oAuth2Api', name: 'Upwork OAuth2' },
  himalayas: { type: 'httpHeaderAuth', name: 'Himalayas API key (optional)' },
  // Lead research (doc 11). Service account with the cloud-platform scope; stored only in n8n.
  vertex: { type: 'googleApi', name: 'Google Vertex AI (Service Account)', predefined: true },
  researchWebhook: { type: 'httpHeaderAuth', name: 'Research Command Webhook (Header Auth)' },
};

const TABLES = JSON.parse(readFileSync(join(ROOT, 'config', 'data-tables.json'), 'utf8')).tables;
export const TABLE_NAMES = TABLES.map((t) => t.name);
export const TABLE_KEYS = Object.fromEntries(TABLES.map((t) => [t.name, t.key]));

function tableRef(table) {
  if (!TABLE_NAMES.includes(table)) throw new Error(`unknown Data Table ${table}`);
  // 'name' mode resolves by table name at runtime (n8n-nodes-base DataTable v1.1), so imports need no ID mapping.
  return ids.tables[table]
    ? { __rl: true, mode: 'id', value: ids.tables[table], cachedResultName: table }
    : { __rl: true, mode: 'name', value: table };
}

function filter(conditions) {
  return {
    matchType: 'allConditions',
    filters: { conditions: conditions.map(([keyName, condition, keyValue]) => (keyValue === undefined ? { keyName, condition } : { keyName, condition, keyValue })) },
  };
}

function mapColumns(table, rowExpr, only) {
  const def = TABLES.find((t) => t.name === table);
  const cols = only || Object.keys(def.columns);
  for (const c of cols) if (!def.columns[c]) throw new Error(`${table}.${c} not defined in config/data-tables.json`);
  return {
    mappingMode: 'defineBelow',
    value: Object.fromEntries(cols.map((c) => [c, `={{ ${rowExpr}.${c} }}`])),
    matchingColumns: [],
    schema: cols.map((c) => ({ id: c, displayName: c, required: false, defaultMatch: false, display: true, type: def.columns[c] === 'date' ? 'dateTime' : def.columns[c], canBeUsedToMatch: true })),
    attemptToConvertTypes: true,
    convertFieldsToString: false,
  };
}
