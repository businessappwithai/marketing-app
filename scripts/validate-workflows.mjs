#!/usr/bin/env node
// Validates n8n/workflows/*.json:
//  - JSON parses; node names unique; every connection points to an existing node
//  - credentials are references only ({id, name}); no inline secrets in parameters
//  - every Code node's shared block matches n8n/code/*.js exactly (drift check)
//  - every Code node parses as an async function body
//  - committed workflows equal a fresh build (run `npm run build:workflows` after edits)
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { ROOT, sharedBlock, SHARED_MARKER, GLUE_MARKER } from './lib/wf.mjs';

const DIR = join(ROOT, 'n8n', 'workflows');
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
const SECRET_KEYS = /^(password|secret|token|apiKey|api_key|accessToken|clientSecret|privateKey)$/i;
const errors = [];
const err = (f, m) => errors.push(`${f}: ${m}`);

function walk(obj, path, f) {
  if (obj && typeof obj === 'object') {
    for (const [k, v] of Object.entries(obj)) {
      if (SECRET_KEYS.test(k) && typeof v === 'string' && v && !v.startsWith('=')) err(f, `possible inline secret at ${path}.${k}`);
      if (/^authorization$/i.test(String(obj.name || '')) && k === 'value' && typeof v === 'string' && !v.startsWith('=')) err(f, `inline Authorization header at ${path}`);
      walk(v, `${path}.${k}`, f);
    }
  }
}

const files = readdirSync(DIR).filter((f) => f.endsWith('.json')).sort();
if (!files.length) err('n8n/workflows', 'no workflow files');

for (const f of files) {
  let wf;
  try {
    wf = JSON.parse(readFileSync(join(DIR, f), 'utf8'));
  } catch (e) {
    err(f, `invalid JSON: ${e.message}`);
    continue;
  }
  const names = new Set();
  for (const n of wf.nodes || []) {
    if (names.has(n.name)) err(f, `duplicate node name ${n.name}`);
    names.add(n.name);
    for (const [type, ref] of Object.entries(n.credentials || {})) {
      const extra = Object.keys(ref).filter((k) => !['id', 'name'].includes(k));
      if (extra.length) err(f, `${n.name}: credential ${type} has non-reference keys ${extra.join(',')}`);
    }
    walk(n.parameters, `${n.name}.parameters`, f);
    if (n.type === 'n8n-nodes-base.code') {
      const code = n.parameters.jsCode || '';
      try {
        new AsyncFunction('$', '$input', 'require', code);
      } catch (e) {
        err(f, `${n.name}: Code node does not parse: ${e.message}`);
      }
      const first = code.split('\n')[0];
      if (!first.startsWith(SHARED_MARKER.trim())) {
        err(f, `${n.name}: missing "${SHARED_MARKER.trim()}" header`);
        continue;
      }
      const shared = first.slice(SHARED_MARKER.length).trim().split(/\s+/).filter(Boolean);
      if (shared.length) {
        const expected = sharedBlock(shared);
        const start = code.indexOf('// ---- BEGIN SHARED');
        const end = code.indexOf(GLUE_MARKER);
        if (start < 0 || end < 0 || code.slice(start, end).trim() !== expected.trim()) {
          err(f, `${n.name}: shared code drifted from n8n/code (run npm run build:workflows)`);
        }
      }
    }
  }
  for (const [from, c] of Object.entries(wf.connections || {})) {
    if (!names.has(from)) err(f, `connection from unknown node ${from}`);
    for (const outs of c.main || []) for (const t of outs || []) if (!names.has(t.node)) err(f, `connection to unknown node ${t.node}`);
  }
}

// Committed output must equal a fresh build (without local ids, which are not committed).
try {
  execFileSync(process.execPath, [join(ROOT, 'scripts', 'build-workflows.mjs')], { env: { ...process.env, N8N_IDS_FILE: '/nonexistent' }, stdio: 'pipe' });
  const diff = execFileSync('git', ['status', '--porcelain', '--', 'n8n/workflows'], { cwd: ROOT, encoding: 'utf8' });
  if (diff.trim() && process.env.CI) err('n8n/workflows', `generated workflows differ from committed files:\n${diff}`);
} catch (e) {
  err('build', e.stderr ? e.stderr.toString() : e.message);
}

if (errors.length) {
  console.error(errors.map((e) => `✗ ${e}`).join('\n'));
  process.exit(1);
}
console.log(`✓ ${files.length} workflows valid`);
