'use strict';
// Generic "job cards by link" parser for alert emails. Never follows links.
const { htmlToText, decodeEntities } = require('../text.js');

// ---- BEGIN SHARED alert-common ----
const MAX_JOBS_PER_EMAIL = 50;

/**
 * Splits an alert email into job cards keyed by the job ID found in links.
 * @param {string} html
 * @param {RegExp} linkRe regex with one capture group = job id, tested against each href
 * @returns {Array<{id:string, href:string, anchorTexts:string[], lines:string[]}>}
 */
function extractJobCards(html, linkRe) {
  const src = String(html || '');
  const anchorRe = /<a\b[^>]*href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  const hits = [];
  let m;
  while ((m = anchorRe.exec(src)) !== null) {
    const href = decodeEntities(m[1]);
    const idm = linkRe.exec(href);
    if (idm) hits.push({ id: idm[1], href, text: htmlToText(m[2]), start: m.index, end: anchorRe.lastIndex });
  }
  const cards = [];
  const byId = new Map();
  for (const h of hits) {
    let c = byId.get(h.id);
    if (!c) {
      if (cards.length >= MAX_JOBS_PER_EMAIL) break;
      c = { id: h.id, href: h.href, anchorTexts: [], start: h.start, end: h.end };
      byId.set(h.id, c);
      cards.push(c);
    }
    if (h.text) c.anchorTexts.push(h.text);
    c.end = Math.max(c.end, h.end);
  }
  cards.forEach((c, i) => {
    const next = cards[i + 1];
    const segEnd = next ? next.start : src.length;
    const seg = src.slice(c.start, segEnd);
    c.lines = htmlToText(seg).split('\n').map((l) => l.trim()).filter(Boolean);
    delete c.start;
    delete c.end;
  });
  return cards;
}

/** Splits "Company · Location" / "Company - Location" / "Company | Location". */
function splitCompanyLocation(line) {
  const parts = String(line || '').split(/\s+[·•|]\s+|\s+-\s+/).map((s) => s.trim()).filter(Boolean);
  return { company: parts[0] || '', location: parts.slice(1).join(', ') };
}
// ---- END SHARED alert-common ----

module.exports = { extractJobCards, splitCompanyLocation, MAX_JOBS_PER_EMAIL };
