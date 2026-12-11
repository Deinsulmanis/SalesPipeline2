'use strict';

// HTTP hardening for the dashboard server (security audit 2026-12-06).
// Pure helpers plus Express middleware; no I/O. Every guard here is
// additive: it never blocks a request the dashboard itself makes, and
// non-browser clients (scripts, server-to-server calls, webhooks) that send no
// browser fetch metadata are unaffected.

// ── Response headers (audit L5) ────────────────────────────────────────────────
// No Content-Security-Policy for scripts: the dashboard runs inline scripts and
// handlers, so a script policy would break it. frame-ancestors 'self' still
// stops other sites from framing the dashboard (clickjacking) while the
// dashboard keeps framing its own /send-monitor.html.
const SECURITY_HEADERS = Object.freeze({
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'SAMEORIGIN',
  'Content-Security-Policy': "frame-ancestors 'self'",
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  // Railway serves only HTTPS; browsers ignore this header over plain HTTP.
  'Strict-Transport-Security': 'max-age=15552000',
});

function securityHeaders(_req, res, next) {
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) res.setHeader(name, value);
  next();
}

// ── Cross-site request refusal (audit M2) ─────────────────────────────────────
// Browsers attach cached Basic credentials to cross-site form posts, so an
// authenticated route must not act on a request another site made.
// Sec-Fetch-Site is sent by every current browser and cannot be set by page
// script; where it is missing (old browsers), a present Origin must name this
// host. A request with neither header is not a browser form post and passes.
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const ALLOWED_FETCH_SITES = new Set(['same-origin', 'none']);

function hostOf(value) {
  try { return new URL(String(value)).host.toLowerCase(); } catch (_) { return null; }
}

function requestHosts(req) {
  const headers = req.headers || {};
  return [headers.host, headers['x-forwarded-host']]
    .flatMap(value => String(value || '').split(','))
    .map(value => value.trim().toLowerCase())
    .filter(Boolean);
}

/**
 * Returns null when the request may proceed, otherwise a refusal code.
 * sideEffectGets: GET paths that start work and must be same-origin too.
 */
function crossSiteRefusal(req, { sideEffectGets = new Set() } = {}) {
  const method = String(req.method || 'GET').toUpperCase();
  if (SAFE_METHODS.has(method) && !sideEffectGets.has(req.path)) return null;
  const headers = req.headers || {};
  const site = String(headers['sec-fetch-site'] || '').trim().toLowerCase();
  if (site) return ALLOWED_FETCH_SITES.has(site) ? null : 'cross_site_request';
  const origin = headers.origin;
  if (origin === undefined || origin === '') return null;
  const originHost = hostOf(origin);
  if (!originHost) return 'cross_site_request';
  return requestHosts(req).includes(originHost) ? null : 'cross_site_request';
}

function createCrossSiteGuard(options = {}) {
  const sideEffectGets = new Set(options.sideEffectGets || []);
  const log = options.log || (message => console.warn(message));
  return function crossSiteGuard(req, res, next) {
    const refusal = crossSiteRefusal(req, { sideEffectGets });
    if (!refusal) return next();
    log(`[security] refused ${String(req.method || '').toUpperCase()} ${req.path}: ${refusal}`);
    return res.status(403).json({ error: 'Cross-site request refused', code: refusal });
  };
}

// ── Body parser and final error handler (audit L1/L7) ─────────────────────────
// Express's default handler prints a stack trace unless NODE_ENV=production.
// This one answers malformed or oversized bodies with a plain 4xx and any other
// unhandled error with a generic 500, and logs the detail server-side only.
function finalErrorHandler(log = (...args) => console.error(...args)) {
  // Express recognizes error middleware by its four parameters.
  // eslint-disable-next-line no-unused-vars
  return function handleError(err, req, res, next) {
    if (res.headersSent) return next(err);
    if (err && err.type === 'entity.parse.failed') return res.status(400).json({ error: 'Request body is not valid JSON' });
    if (err && err.type === 'entity.too.large') return res.status(413).json({ error: 'Request body is too large' });
    const status = Number(err && (err.status || err.statusCode));
    if (status >= 400 && status < 500) return res.status(status).json({ error: 'Bad request' });
    log(`[error] ${String(req.method || '')} ${req.path}:`, err && err.stack ? err.stack : err);
    return res.status(500).json({ error: 'Internal server error' });
  };
}

// ── Single-flight (audit L6) ──────────────────────────────────────────────────
// At most one run of a spawned job at a time; a second request is refused
// with 409 instead of starting a duplicate (paid) process.
function createSingleFlight() {
  const running = new Set();
  return {
    tryStart(name) {
      if (running.has(name)) return false;
      running.add(name);
      return true;
    },
    finish(name) { running.delete(name); },
    isRunning(name) { return running.has(name); },
  };
}

module.exports = {
  SECURITY_HEADERS,
  securityHeaders,
  crossSiteRefusal,
  createCrossSiteGuard,
  finalErrorHandler,
  createSingleFlight,
};
