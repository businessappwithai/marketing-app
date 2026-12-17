'use strict';
// Builds the #job-review message (embed + buttons). docs/architecture/07-discord-approval.md
const { buildCustomId } = require('./discord-verify.js');

// ---- BEGIN SHARED discord-message ----
const BAND_COLORS = { strong: 0x2e7d32, possible: 0xf9a825, weak: 0x9e9e9e, reject: 0xc62828 };

function formatBudget(p) {
  if (!p.budget_min && !p.budget_max) return 'Not stated';
  const cur = p.currency || '';
  const fmt = (n) => Number(n).toLocaleString('en-US');
  const range = p.budget_min && p.budget_max && p.budget_min !== p.budget_max
    ? `${fmt(p.budget_min)}–${fmt(p.budget_max)}`
    : fmt(p.budget_max || p.budget_min);
  const suffix = { hourly: '/hr', monthly: '/mo', annual: '/yr', fixed: ' fixed' }[p.rate_type] || '';
  return `${cur} ${range}${suffix}`.trim();
}

/**
 * @param {object} p posting row
 * @param {object} e evaluation row
 * @param {object} a approval row {approval_id, nonce}
 * @param {object} opts {source_name, allow_submit, package_url}
 */
function buildReviewMessage(p, e, a, opts) {
  const o = opts || {};
  const rationale = String(e.rationale || '').split(/\n|(?<=\.)\s/).filter(Boolean).slice(0, 3).join('\n');
  const fields = [
    { name: 'Client / company', value: p.company || 'Unknown', inline: true },
    { name: 'Budget', value: formatBudget(p), inline: true },
    { name: 'Work', value: [p.remote_type, p.employment_type].filter((x) => x && x !== 'unknown').join(' · ') || 'Unknown', inline: true },
    { name: 'Why', value: rationale.slice(0, 1024) || '—' },
  ];
  if (e.risks) fields.push({ name: 'Risks', value: String(e.risks).slice(0, 1024) });
  if (o.package_url) fields.push({ name: 'Package', value: o.package_url });
  const embed = {
    title: `[${String(e.fit_band || '').toUpperCase()} · ${e.score}] ${p.title}`.slice(0, 256),
    url: p.url,
    description: `Source: ${o.source_name || p.source_id}`,
    color: BAND_COLORS[e.fit_band] || 0x607d8b,
    fields,
    footer: p.attribution ? { text: p.attribution } : undefined,
    timestamp: p.posted_at || undefined,
  };
  const buttons = [];
  if (o.allow_submit) buttons.push({ type: 2, style: 3, label: 'Approve & Submit', custom_id: buildCustomId('submit', a.approval_id, a.nonce) });
  buttons.push({ type: 2, style: 5, label: 'Open official link', url: p.url });
  buttons.push({ type: 2, style: 1, label: 'Mark applied', custom_id: buildCustomId('mark_applied', a.approval_id, a.nonce) });
  buttons.push({ type: 2, style: 2, label: 'Regenerate', custom_id: buildCustomId('regenerate', a.approval_id, a.nonce) });
  buttons.push({ type: 2, style: 4, label: 'Reject', custom_id: buildCustomId('reject', a.approval_id, a.nonce) });
  const row2 = [{ type: 2, style: 2, label: 'Snooze 24h', custom_id: buildCustomId('snooze', a.approval_id, a.nonce) }];
  return {
    embeds: [embed],
    components: [{ type: 1, components: buttons }, { type: 1, components: row2 }],
    allowed_mentions: { parse: [] },
  };
}
// ---- END SHARED discord-message ----

module.exports = { buildReviewMessage, formatBudget };
