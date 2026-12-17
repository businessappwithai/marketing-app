#!/usr/bin/env node
// One-shot bootstrap run by the `n8n-bootstrap` compose service after n8n is healthy.
//   1. creates the n8n owner account on first start (N8N_OWNER_* from .env), else logs in
//   2. mints a short-lived, scoped public-API key (deleted again at the end)
//   3. creates/updates the "OpenClaw API" Header Auth credential in n8n's encrypted store
//      from OPENCLAW_GATEWAY_TOKEN (infrastructure secret from .env, never written to workflow JSON)
//   4. runs scripts/n8n-sync.mjs: Data Tables + seeds, workflow import, ID linking
// Idempotent: safe on every `docker compose up`.
//
// Platform credentials (Discord bot, Gmail, Freelancer, Upwork, …) are NOT created here:
// enter them in the n8n UI (Credentials). See README "Credentials".
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { ROOT } from './lib/wf.mjs';

const BASE = (process.env.N8N_INTERNAL_URL || 'http://n8n:5678').replace(/\/$/, '');
const EMAIL = process.env.N8N_OWNER_EMAIL || '';
const PASSWORD = process.env.N8N_OWNER_PASSWORD || '';
const OC_TOKEN = process.env.OPENCLAW_GATEWAY_TOKEN || '';
const KEY_LABEL = 'compose-bootstrap';
const OC_CRED = 'OpenClaw API';

let cookie = '';
// One retry when a pooled keep-alive socket was closed by n8n while we waited (UND_ERR_SOCKET / ECONNRESET).
async function fetchRetry(url, init) {
  try {
    return await fetch(url, init);
  } catch (e) {
    if (!e.cause || !['UND_ERR_SOCKET', 'ECONNRESET', 'UND_ERR_CLOSED'].includes(e.cause.code)) throw e;
    return fetch(url, init);
  }
}

async function rest(method, path, body, { allow = [] } = {}) {
  const res = await fetchRetry(`${BASE}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', Accept: 'application/json', ...(cookie ? { Cookie: cookie } : {}), browser_id: 'compose-bootstrap' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const set = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
  const auth = set.find((c) => c.startsWith('n8n-auth='));
  if (auth) cookie = auth.split(';')[0];
  const text = await res.text();
  if (!res.ok && !allow.includes(res.status)) throw new Error(`${method} ${path} → ${res.status}: ${text.slice(0, 300)}`);
  try { return { status: res.status, body: JSON.parse(text) }; } catch { return { status: res.status, body: text }; }
}

async function waitForN8n() {
  for (let i = 0; i < 120; i++) {
    try {
      const r = await fetch(`${BASE}/healthz/readiness`);
      if (r.ok) return;
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 5000));
  }
  throw new Error(`n8n not ready at ${BASE}`);
}

async function main() {
  if (!EMAIL || !PASSWORD) throw new Error('Set N8N_OWNER_EMAIL and N8N_OWNER_PASSWORD in .env');
  if (!OC_TOKEN || OC_TOKEN === 'change-me') throw new Error('Set OPENCLAW_GATEWAY_TOKEN in .env (openssl rand -hex 32)');
  await waitForN8n();

  const settings = (await rest('GET', '/rest/settings')).body.data || {};
  if (settings.userManagement && settings.userManagement.showSetupOnFirstLoad) {
    await rest('POST', '/rest/owner/setup', { email: EMAIL, firstName: 'AppWithAI', lastName: 'Owner', password: PASSWORD });
    console.log('✓ n8n owner account created');
  }
  await rest('POST', '/rest/login', { emailOrLdapLoginId: EMAIL, password: PASSWORD });
  console.log('✓ logged in to n8n');

  // Fresh scoped API key for this run only.
  const listed = (await rest('GET', '/rest/api-keys')).body.data;
  for (const k of (Array.isArray(listed) ? listed : (listed && listed.items) || [])) {
    if (k.label === KEY_LABEL) await rest('DELETE', `/rest/api-keys/${k.id}`);
  }
  const available = (await rest('GET', '/rest/api-keys/scopes')).body.data || [];
  const scopes = available.filter((s) => /^(workflow|dataTable|dataTableRow|dataTableColumn):/.test(s) || ['credential:create', 'credential:list', 'credential:update'].includes(s));
  const created = (await rest('POST', '/rest/api-keys', { label: KEY_LABEL, scopes, expiresAt: Date.now() + 3600 * 1000 })).body.data;
  const apiKey = created.rawApiKey || created.apiKey;
  const keyId = created.id;
  const api = async (method, path, body) => {
    const res = await fetchRetry(`${BASE}/api/v1${path}`, { method, headers: { 'X-N8N-API-KEY': apiKey, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    const text = await res.text();
    if (!res.ok) throw new Error(`${method} /api/v1${path} → ${res.status}: ${text.slice(0, 300)}`);
    return text ? JSON.parse(text) : {};
  };

  try {
    // OpenClaw gateway credential (Header Auth: Authorization: Bearer <token>).
    const data = { name: 'Authorization', value: `Bearer ${OC_TOKEN}` };
    const existing = ((await api('GET', '/credentials?limit=250')).data || []).find((c) => c.name === OC_CRED);
    if (existing) {
      await api('PATCH', `/credentials/${existing.id}`, { name: OC_CRED, type: 'httpHeaderAuth', data });
      console.log(`✓ credential "${OC_CRED}" updated`);
    } else {
      await api('POST', '/credentials', { name: OC_CRED, type: 'httpHeaderAuth', data });
      console.log(`✓ credential "${OC_CRED}" created`);
    }

    // Async child process: a blocking execFileSync would stall this event loop for minutes.
    await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [join(ROOT, 'scripts', 'n8n-sync.mjs')], {
        env: { ...process.env, N8N_API_URL: `${BASE}/api/v1`, N8N_API_KEY: apiKey },
        stdio: 'inherit',
      });
      child.on('error', reject);
      child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`n8n-sync exited with code ${code}`))));
    });
  } finally {
    await rest('DELETE', `/rest/api-keys/${keyId}`, undefined, { allow: [404] });
    console.log('✓ temporary API key removed');
  }
  console.log('Bootstrap complete. Next: add the platform credentials in n8n (Credentials), fill the `settings` Data Table, then publish the workflows.');
}

main().catch((e) => {
  console.error(`bootstrap failed: ${e.message}${e.cause ? ` (${e.cause.code || e.cause.message})` : ""}`);
  process.exit(1);
});
