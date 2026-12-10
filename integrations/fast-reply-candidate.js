'use strict';
// Fast-reply trigger filter (2026-12-09). READ-ONLY.
//
// The fast-reply probe used to start a full check-only pass for ANY new INBOX
// message. Activated inboxes keep receiving mail that is not from a lead
// (mostly warm-up traffic): on 2026-12-09 the three outreachplateau inboxes got
// about 7 such messages an hour each, which kept check-only passes running back
// to back from 06:00 to 21:00 Pacific for 4 real replies.
//
// A new message now starts a pass only when the check-only pass could attribute
// it, using the same keys as matchMailboxMessages (gmail-mailbox-observer.js):
//   - From is a lead's address,
//   - the Gmail thread is one our recorded sends are in,
//   - In-Reply-To / References names one of our recorded RFC Message-IDs,
//   - or it is a delivery notice (mailer-daemon / postmaster / DSN report).
// Anything else stays for the :15/:45 check-only pass, which observes every
// message from its own cursor, so nothing is skipped; it only waits.
//
// Every doubt counts the message (fail open): no From header, no lead index,
// a failed index load. The index is rebuilt from the outreach snapshot at most
// every few minutes, and only when a new message needs a verdict.
//
// A message deleted before the probe could read it (Gmail 404; warm-up tools
// remove theirs within minutes) arrives as { id, threadId, deleted: true }.
// The check-only pass cannot read it either: the observer records it as
// unavailable and re-reads only its thread. So it starts a pass only when that
// thread is one of ours (2026-12-10: four such messages started two passes).

const { headerValue, parseAddr, normalizeRfcId, rfcIdsFromValue } = require('./gmail-mailbox-observer');
const { isDeliveryNotice } = require('./delivery-status');

// Headers the verdict reads; the probe fetches these with format 'metadata'.
const CANDIDATE_HEADERS = Object.freeze(['From', 'Subject', 'In-Reply-To', 'References', 'Content-Type']);
const DEFAULT_MAX_AGE_MS = 10 * 60 * 1000;

const norm = value => String(value || '').trim().toLowerCase();

function parseMetadata(raw) {
  if (raw && typeof raw === 'object') return raw;
  try { return JSON.parse(raw || '{}') || {}; } catch (_) { return {}; }
}

// Lead addresses, our sends' Gmail thread ids and RFC Message-IDs. Superset of
// the observer's per-inbox indexes, so it can only count more, never less.
function buildSenderIndex(dataset) {
  const emails = new Set();
  const threads = new Set();
  const rfcIds = new Set();
  for (const lead of (dataset && dataset.leads) || []) {
    const email = norm(lead && lead.email);
    if (email.includes('@')) emails.add(email);
  }
  for (const row of (dataset && dataset.activities) || []) {
    const metadata = parseMetadata(row && row.metadata);
    const threadId = String(metadata.gmailThreadId || '').trim();
    if (threadId) threads.add(threadId);
    const rfc = normalizeRfcId(metadata.rfcMessageId);
    if (rfc) rfcIds.add(rfc);
  }
  return { emails, threads, rfcIds };
}

// { candidate, reason } for one Gmail message (metadata format is enough).
function classifyMessage(message, index) {
  if (message && message.deleted) {
    if (!index) return { candidate: true, reason: 'index_unavailable' };
    const threadId = String(message.threadId || '').trim();
    if (threadId && index.threads.has(threadId)) return { candidate: true, reason: 'deleted_in_lead_thread' };
    return { candidate: false, reason: 'deleted_outside_lead_threads' };
  }
  const payload = (message && message.payload) || {};
  const from = parseAddr(headerValue(payload, 'From'));
  if (!from) return { candidate: true, reason: 'no_from' };
  if (isDeliveryNotice(payload, from)) return { candidate: true, reason: 'delivery_notice' };
  if (!index) return { candidate: true, reason: 'index_unavailable' };
  if (index.emails.has(from)) return { candidate: true, reason: 'lead_address' };
  if (message.threadId && index.threads.has(String(message.threadId))) return { candidate: true, reason: 'lead_thread' };
  const refs = [...rfcIdsFromValue(headerValue(payload, 'In-Reply-To')), ...rfcIdsFromValue(headerValue(payload, 'References'))];
  if (refs.some(id => index.rfcIds.has(id))) return { candidate: true, reason: 'lead_reference' };
  return { candidate: false, reason: 'no_lead_match' };
}

// The probe's isReplyCandidate(message) hook. loadDataset returns the outreach
// snapshot ({ leads, activities }); it is called at most once per maxAgeMs.
function createReplyCandidateFilter({ loadDataset, maxAgeMs = DEFAULT_MAX_AGE_MS, now = Date.now, log = () => {} } = {}) {
  if (typeof loadDataset !== 'function') throw new Error('createReplyCandidateFilter requires loadDataset');
  let index = null;
  let builtAt = 0;
  let retryAt = 0;
  let pending = null;
  async function currentIndex() {
    if (index && now() - builtAt < maxAgeMs) return index;
    // A failed load is retried after maxAgeMs, not on every probe.
    if (!pending && now() < retryAt) return index;
    if (!pending) {
      pending = Promise.resolve().then(loadDataset).then(dataset => {
        const next = buildSenderIndex(dataset);
        // An empty snapshot would filter every reply out: keep the last good
        // index (or none, which counts everything).
        if (!next.emails.size) throw new Error('outreach snapshot has no lead addresses');
        index = next;
        builtAt = now();
        return index;
      }).finally(() => { pending = null; });
    }
    try {
      return await pending;
    } catch (error) {
      log(`[fast-reply] lead index unavailable (${error && error.message}); ${index ? 'using the previous index' : 'counting every new message'}`);
      retryAt = now() + maxAgeMs;
      return index;
    }
  }
  return async function isReplyCandidate(message) {
    return classifyMessage(message, await currentIndex());
  };
}

module.exports = { createReplyCandidateFilter, buildSenderIndex, classifyMessage, CANDIDATE_HEADERS, DEFAULT_MAX_AGE_MS };
