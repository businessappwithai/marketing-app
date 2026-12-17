'use strict';

// ---- BEGIN SHARED canonicalize-url ----
const TRACKING_PARAMS = [
  /^utm_/i, /^ref$/i, /^refid$/i, /^trk/i, /^trackingid$/i, /^gclid$/i, /^fbclid$/i,
  /^mc_[ce]id$/i, /^source$/i, /^src$/i, /^lipi$/i, /^midtoken$/i, /^midsig$/i, /^eid$/i,
];

function canonicalizeUrl(input) {
  if (!input) return '';
  let u;
  try {
    u = new URL(String(input).trim());
  } catch (e) {
    return String(input).trim();
  }
  if (u.protocol === 'http:') u.protocol = 'https:';
  u.hostname = u.hostname.toLowerCase();
  u.hash = '';
  const keep = [];
  for (const [k, v] of u.searchParams) {
    if (!TRACKING_PARAMS.some((re) => re.test(k))) keep.push([k, v]);
  }
  keep.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  u.search = '';
  for (const [k, v] of keep) u.searchParams.append(k, v);
  if (u.pathname.length > 1 && u.pathname.endsWith('/')) u.pathname = u.pathname.replace(/\/+$/, '');
  return u.toString();
}
// ---- END SHARED canonicalize-url ----

module.exports = { canonicalizeUrl };
