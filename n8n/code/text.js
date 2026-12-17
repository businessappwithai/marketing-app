'use strict';
// Text helpers: HTML -> text, excerpts, budget parsing, remote detection.

// ---- BEGIN SHARED text ----
const HTML_ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'" };

function decodeEntities(s) {
  return String(s || '').replace(/&(#x[0-9a-f]+|#\d+|[a-z0-9]+);/gi, (m, e) => {
    const k = e.toLowerCase();
    if (k.startsWith('#x')) return String.fromCodePoint(parseInt(k.slice(2), 16));
    if (k.startsWith('#')) return String.fromCodePoint(parseInt(k.slice(1), 10));
    return Object.prototype.hasOwnProperty.call(HTML_ENTITIES, k) ? HTML_ENTITIES[k] : m;
  });
}

function htmlToText(html) {
  if (!html) return '';
  let s = String(html);
  // Greenhouse returns entity-encoded HTML; decode once first if it looks encoded.
  if (/&lt;\w/.test(s)) s = decodeEntities(s);
  s = s
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|h[1-6]|tr|ul|ol)>/gi, '\n')
    .replace(/<li[^>]*>/gi, '- ')
    .replace(/<[^>]+>/g, ' ');
  s = decodeEntities(s);
  return s
    .split('\n')
    .map((l) => l.replace(/[ \t\f\v\u00a0]+/g, ' ').trim())
    .filter((l, i, arr) => l || (i > 0 && arr[i - 1]))
    .join('\n')
    .trim();
}

function excerpt(text, max) {
  const limit = max || 4000;
  const t = String(text || '');
  if (t.length <= limit) return t;
  const cut = t.slice(0, limit);
  const sp = cut.lastIndexOf(' ');
  return (sp > limit * 0.8 ? cut.slice(0, sp) : cut) + '…';
}

const CURRENCY_SYMBOLS = { '$': 'USD', 'US$': 'USD', '€': 'EUR', '£': 'GBP', '₹': 'INR', 'A$': 'AUD', 'C$': 'CAD' };

function toNumber(raw, suffix) {
  let n = parseFloat(String(raw).replace(/,/g, ''));
  if (Number.isNaN(n)) return null;
  const s = (suffix || '').toLowerCase();
  if (s === 'k') n *= 1000;
  if (s === 'm') n *= 1000000;
  if (s === 'l' || s === 'lakh' || s === 'lakhs' || s === 'lpa') n *= 100000;
  return n;
}

/**
 * Parse free-text budget/salary like "$40-60/hr", "$3,000 - $5,000", "₹12-18 LPA",
 * "€500 fixed", "USD 90k–120k per year". Returns nulls when nothing is recognized.
 */
function parseBudget(input) {
  const out = { budget_min: null, budget_max: null, currency: '', rate_type: 'unknown' };
  if (!input) return out;
  const s = String(input).replace(/\u2013|\u2014/g, '-');

  const sym = s.match(/(US\$|A\$|C\$|\$|€|£|₹)/);
  const code = s.match(/\b(USD|EUR|GBP|INR|AUD|CAD)\b/i);
  if (code) out.currency = code[1].toUpperCase();
  else if (sym) out.currency = CURRENCY_SYMBOLS[sym[1]];
  if (/\b(lpa|lakhs?)\b/i.test(s) && !out.currency) out.currency = 'INR';

  const num = '(\\d[\\d,]*(?:\\.\\d+)?)\\s*(k|m|lpa|lakhs?|l)?\\b';
  const range = new RegExp(`${num}\\s*(?:-|to)\\s*(?:US\\$|A\\$|C\\$|\\$|€|£|₹)?\\s*${num}`, 'i');
  const single = new RegExp(num, 'i');
  const r = s.match(range);
  if (r) {
    const suffix2 = r[4] || r[2];
    out.budget_min = toNumber(r[1], r[2] || suffix2);
    out.budget_max = toNumber(r[3], suffix2);
  } else {
    const m = s.match(single);
    if (m) {
      out.budget_min = toNumber(m[1], m[2]);
      out.budget_max = out.budget_min;
    }
  }

  if (/(\/\s*h(ou)?r|per hour|hourly|\/hr)/i.test(s)) out.rate_type = 'hourly';
  else if (/(\/\s*mo(nth)?|per month|monthly)/i.test(s)) out.rate_type = 'monthly';
  else if (/(lpa|per annum|per year|\/\s*y(ea)?r|annual|annually)/i.test(s)) out.rate_type = 'annual';
  else if (/(fixed|budget|project)/i.test(s)) out.rate_type = 'fixed';
  return out;
}

function detectRemoteType(...parts) {
  const s = parts.filter(Boolean).join(' ').toLowerCase();
  if (/\bhybrid\b/.test(s)) return 'hybrid';
  if (/\b(remote|work from home|wfh|anywhere|distributed)\b/.test(s)) return 'remote';
  if (/\b(on-?site|in[- ]office)\b/.test(s)) return 'onsite';
  return 'unknown';
}

function normalizeEmploymentType(v) {
  const s = String(v || '').toLowerCase().replace(/[_-]/g, ' ');
  if (/intern/.test(s)) return 'internship';
  if (/part/.test(s)) return 'part_time';
  if (/(contract|contractor|temporary|freelance)/.test(s)) return 'contract';
  if (/full/.test(s)) return 'full_time';
  return 'unknown';
}

function toIsoDate(v) {
  if (v === null || v === undefined || v === '') return '';
  let d;
  if (typeof v === 'number') d = new Date(v < 1e12 ? v * 1000 : v);
  else d = new Date(v);
  return Number.isNaN(d.getTime()) ? '' : d.toISOString();
}

function csv(list) {
  return (Array.isArray(list) ? list : String(list || '').split(','))
    .map((x) => String(x).trim().toLowerCase())
    .filter(Boolean)
    .filter((x, i, a) => a.indexOf(x) === i)
    .join(',');
}
// ---- END SHARED text ----

module.exports = {
  decodeEntities, htmlToText, excerpt, parseBudget, detectRemoteType,
  normalizeEmploymentType, toIsoDate, csv,
};
