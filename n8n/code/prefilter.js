'use strict';
// Deterministic prefilter (docs/architecture/04-pipeline.md#5-prefilter-deterministic-no-llm).

// ---- BEGIN SHARED prefilter ----
/**
 * @param {object} p   canonical posting row (+ optional description_full)
 * @param {Array<{kind:string,value:string,enabled:boolean}>} rules rows from the `filters` Data Table
 * @param {string} nowIso
 * @returns {{pass:boolean, reason:string}}
 */
function prefilter(p, rules, nowIso) {
  const active = (rules || []).filter((r) => r.enabled !== false && r.enabled !== 'false');
  const byKind = (k) => active.filter((r) => r.kind === k).map((r) => String(r.value));
  const hay = ` ${String(p.title || '')} ${String(p.description_full || p.description_excerpt || '')} ${String(p.skills || '')} `.toLowerCase();
  const has = (kw) => {
    const k = kw.toLowerCase().trim();
    if (!k) return false;
    const esc = k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`(^|[^a-z0-9])${esc}([^a-z0-9]|$)`).test(hay);
  };

  const now = nowIso ? new Date(nowIso) : new Date();
  if (p.expires_at && new Date(p.expires_at) < now) return { pass: false, reason: 'expired' };

  for (const kw of byKind('exclude_keyword')) {
    if (has(kw)) return { pass: false, reason: `exclude_keyword:${kw}` };
  }

  const designOnly = active.some((r) => r.kind === 'design_only_exclusion');
  if (designOnly) {
    const design = /(logo|brand(ing)? identity|illustration|graphic design|banner design|flyer|packaging design)/i;
    const app = /(app|application|portal|dashboard|crm|erp|workflow|database|system|platform|automation|integration)/i;
    if (design.test(p.title || '') && !app.test(hay)) return { pass: false, reason: 'design_only' };
  }

  const includes = byKind('include_keyword');
  if (includes.length && !includes.some(has)) return { pass: false, reason: 'no_include_keyword' };

  const max = p.budget_max || p.budget_min;
  if (max) {
    const minFor = (kind) => {
      const cur = String(p.currency || '').toUpperCase();
      for (const v of byKind(kind)) {
        const [amount, c] = v.split(/\s+/);
        if (!c || c.toUpperCase() === cur) return Number(amount);
      }
      return null;
    };
    if (p.rate_type === 'hourly') {
      const m = minFor('min_hourly');
      if (m !== null && max < m) return { pass: false, reason: `below_min_hourly:${m}` };
    } else if (p.rate_type === 'fixed') {
      const m = minFor('min_budget');
      if (m !== null && max < m) return { pass: false, reason: `below_min_budget:${m}` };
    }
  }

  const remote = byKind('allowed_remote');
  if (remote.length && p.remote_type && p.remote_type !== 'unknown' && !remote.includes(p.remote_type)) {
    return { pass: false, reason: `remote_type:${p.remote_type}` };
  }

  const emp = byKind('allowed_employment');
  if (emp.length && p.employment_type && p.employment_type !== 'unknown' && !emp.includes(p.employment_type)) {
    return { pass: false, reason: `employment_type:${p.employment_type}` };
  }

  return { pass: true, reason: '' };
}

function scoreThreshold(rules) {
  const r = (rules || []).find((x) => x.kind === 'score_threshold' && x.enabled !== false && x.enabled !== 'false');
  return r ? Number(r.value) : 65;
}
// ---- END SHARED prefilter ----

module.exports = { prefilter, scoreThreshold };
