'use strict';
/**
 * Email masking for the production process logs.
 *
 * Security audit 2026-12-06, M5: every check pass wrote lead email addresses,
 * with their reply class (unsubscribe requests included), to Railway's deploy
 * logs. Over time that builds a prospect and opt-out list in third-party log
 * storage.
 *
 * In production, the server masks the part before the @ of every address it
 * writes to stdout or stderr, including the agent output it relays. The domain
 * stays, plus a short stable tag, so one lead can still be followed through a
 * run:
 *
 *   jane.doe@acme.com  ->  [e:1a2b3c4d]@acme.com
 *
 * To find a known address in the logs, compute its tag:
 *   node -e "console.log(require('./integrations/log-redaction').emailTag('jane.doe@acme.com'))"
 *
 * Addresses on our own sending domains stay readable, so per-inbox lines still
 * say which mailbox did what. The dashboard run log (agentState.log, behind
 * login) is not touched: only the process streams are masked.
 *
 * LOG_EMAIL_REDACTION=off turns masking off (for a short debugging session);
 * LOG_EMAIL_REDACTION=on turns it on outside Railway.
 */
const crypto = require('node:crypto');

// local@domain.tld. The TLD must be letters, so package specs such as
// axios@1.18.1 and scoped names such as @scope/pkg are left alone.
const EMAIL_PATTERN = /([A-Za-z0-9._%+-]+)@((?:[A-Za-z0-9-]+\.)+[A-Za-z]{2,})/g;
const INSTALLED = Symbol.for('salespipeline2.logRedaction');

function emailTag(email) {
  return crypto.createHash('sha256').update(String(email).trim().toLowerCase()).digest('hex').slice(0, 8);
}

/**
 * Mask every email address in text. keepDomains: a Set of lowercase domains
 * whose addresses stay readable (our own senders).
 */
function redactEmails(text, keepDomains = new Set()) {
  const value = String(text);
  if (!value.includes('@')) return value;
  return value.replace(EMAIL_PATTERN, (match, local, domain) => {
    if (keepDomains.has(domain.toLowerCase())) return match;
    return `[e:${emailTag(match)}]@${domain}`;
  });
}

function redactionWanted(env = process.env) {
  const setting = String(env.LOG_EMAIL_REDACTION || '').trim().toLowerCase();
  if (setting === 'off') return false;
  if (setting === 'on') return true;
  return Boolean(env.RAILWAY_ENVIRONMENT);
}

/** Domains of our own sender addresses. Never throws. */
function ownDomains(emails = []) {
  const domains = new Set();
  for (const email of emails) {
    const at = String(email || '').lastIndexOf('@');
    if (at > 0) domains.add(String(email).slice(at + 1).trim().toLowerCase());
  }
  domains.delete('');
  return domains;
}

/**
 * Wrap the write() of each stream so every address is masked on its way out.
 * Strings are masked. A Buffer is masked only when it is whole UTF-8 text; a
 * chunk that ends inside a multi-byte character passes through unchanged
 * rather than being corrupted. Installing twice is a no-op.
 */
function installStreamRedaction({
  env = process.env, streams = [process.stdout, process.stderr], keepEmails = [],
} = {}) {
  if (!redactionWanted(env)) return { installed: false };
  const keep = ownDomains(keepEmails);
  let installed = 0;
  for (const stream of streams) {
    if (!stream || typeof stream.write !== 'function' || stream[INSTALLED]) continue;
    const original = stream.write;
    stream.write = function redactingWrite(chunk, ...rest) {
      try {
        if (typeof chunk === 'string') {
          chunk = redactEmails(chunk, keep);
        } else if (Buffer.isBuffer(chunk) && chunk.includes(0x40)) {
          const text = chunk.toString('utf8');
          if (!text.includes('�')) chunk = Buffer.from(redactEmails(text, keep), 'utf8');
        }
      } catch {
        // Masking must never stop a log line, let alone the process.
      }
      return original.call(this, chunk, ...rest);
    };
    stream[INSTALLED] = true;
    installed += 1;
  }
  return { installed: installed > 0, keptDomains: keep.size };
}

module.exports = { EMAIL_PATTERN, emailTag, redactEmails, redactionWanted, ownDomains, installStreamRedaction };
