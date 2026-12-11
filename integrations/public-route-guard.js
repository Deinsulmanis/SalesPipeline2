'use strict';

// Abuse limits for the unauthenticated tracking routes /p, /p/:token and
// /engaged (security audit M10). Pure, in-memory, injected clock.
//
// The visitor always gets the same redirect or pixel; only the Google Sheets
// work behind it is limited, so a real prospect never sees a difference.

// Rate-limit key. Railway's edge overwrites X-Real-IP with the connecting
// client; X-Forwarded-For's leftmost value is client-controlled.
function limiterKey(req) {
  const realIp = String(req.headers?.['x-real-ip'] || '').trim();
  return realIp || String(req.socket?.remoteAddress || req.ip || 'unknown');
}

/**
 * Bounds Sheets appends: `perKey` per client per window and `globalPerWindow`
 * across all clients. allow(key) returns true and counts when under both.
 */
function createAppendLimiter({
  perKey = 30,
  globalPerWindow = 600,
  windowMs = 10 * 60 * 1000,
  maxKeys = 10000,
  now = () => Date.now(),
} = {}) {
  const buckets = new Map();
  let global = { count: 0, resetAt: 0 };

  function sweep() {
    const t = now();
    for (const [key, rec] of buckets) if (t >= rec.resetAt) buckets.delete(key);
  }

  function allow(key) {
    const t = now();
    if (t >= global.resetAt) global = { count: 0, resetAt: t + windowMs };
    if (buckets.size >= maxKeys) sweep();
    let rec = buckets.get(key);
    if (!rec || t >= rec.resetAt) {
      rec = { count: 0, resetAt: t + windowMs };
      buckets.set(key, rec);
    }
    if (rec.count >= perKey || global.count >= globalPerWindow) return false;
    rec.count += 1;
    global.count += 1;
    return true;
  }

  return { allow, size: () => buckets.size };
}

// Short proposal tokens are sha1(lead id) cut to 10 hex characters
// (proposalToken in server.js and outreach-agent.js).
const PROPOSAL_TOKEN_RE = /^[0-9a-f]{10}$/;
const isProposalTokenShape = token => PROPOSAL_TOKEN_RE.test(String(token || ''));

/**
 * token -> lead index built from ONE sheet read and reused.
 * - A hit is served from the index for up to ttlMs.
 * - A miss rebuilds the index at most once per missRefreshMs, so unknown
 *   tokens cannot drive a sheet read per request.
 * - Concurrent rebuilds share one read.
 * load() resolves to an array of { token, lead }.
 */
function createTokenIndex({
  load,
  ttlMs = 10 * 60 * 1000,
  missRefreshMs = 60 * 1000,
  now = () => Date.now(),
} = {}) {
  if (typeof load !== 'function') throw new Error('createTokenIndex needs load()');
  let index = null;
  let builtAt = 0;
  let inflight = null;

  function rebuild() {
    if (!inflight) {
      inflight = Promise.resolve()
        .then(() => load())
        .then(entries => {
          const next = new Map();
          // First row wins for a duplicated id, as the old linear scan did.
          for (const entry of entries || []) if (entry && entry.token && !next.has(entry.token)) next.set(entry.token, entry.lead);
          index = next;
          builtAt = now();
          return index;
        })
        .finally(() => { inflight = null; });
    }
    return inflight;
  }

  async function resolve(token) {
    const age = now() - builtAt;
    if (!index || age >= ttlMs) await rebuild();
    else if (!index.has(token) && age >= missRefreshMs) await rebuild();
    return index.get(token) || null;
  }

  return { resolve };
}

module.exports = {
  limiterKey,
  createAppendLimiter,
  isProposalTokenShape,
  createTokenIndex,
};
