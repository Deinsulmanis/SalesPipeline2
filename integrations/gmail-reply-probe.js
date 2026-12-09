'use strict';
// Fast reply detection probe. READ-ONLY: Gmail users.getProfile and
// users.history.list. It keeps its own in-memory position per inbox and never
// touches the observer's checkpoint; the regular check-only pass (which owns
// the cursor, classification and every write) is started only when a new
// INBOX message has arrived. If a triggered pass fails, the :15/:45 pass still
// observes the same messages, so nothing is skipped. With isReplyCandidate it
// also reads users.messages.get (metadata only) for each new INBOX message.
//
// The new positions are held back until the caller calls commit(), which it
// does only once the check-only pass has actually started. A pass that could
// not start (another agent pass was running) leaves the old positions, so the
// next probe sees the same messages and tries again (2026-11-30).
//
// Optional isReplyCandidate(message) (fast-reply-candidate.js, 2026-12-09):
// each new INBOX message is read with users.messages.get (format 'metadata',
// headers only) and counted only when the check-only pass could attribute it
// to a lead. The rest are reported as nonLead and left for the :15/:45 pass.
// A failed read or verdict counts the message, as before. Verdicts are kept by
// message id, so a retried probe does not read the same message again.

const VERDICT_CACHE_LIMIT = 2000;

function createReplyProbe({ listInboxes, gmailFor, isReplyCandidate = null, candidateHeaders = [], log = () => {} }) {
  const position = new Map();
  const verdicts = new Map();
  async function counts(gmail, inbox, item) {
    const id = item.message?.id;
    if (!id) return true;
    const key = `${inbox.id}:${id}`;
    if (verdicts.has(key)) return verdicts.get(key);
    let verdict = true;
    try {
      const res = await gmail.users.messages.get({ userId: 'me', id, format: 'metadata', metadataHeaders: candidateHeaders });
      const message = { ...res.data, threadId: res.data?.threadId || item.message.threadId };
      verdict = (await isReplyCandidate(message)).candidate !== false;
    } catch (error) {
      const status = Number(error.code || error.status || error.response?.status);
      log(`[fast-reply] probe ${inbox.id} could not read a new message (${status || error.message}); counting it`);
      return true;                                   // not cached: the next probe may read it
    }
    verdicts.set(key, verdict);
    if (verdicts.size > VERDICT_CACHE_LIMIT) verdicts.delete(verdicts.keys().next().value);
    return verdict;
  }
  return async function probe() {
    const pending = new Map();
    const summary = { inboxes: 0, newInbound: 0, nonLead: 0, errors: 0, initialized: 0,
      commit() { for (const [id, value] of pending) position.set(id, value); pending.clear(); } };
    for (const inbox of listInboxes()) {
      summary.inboxes += 1;
      try {
        const gmail = gmailFor(inbox);
        const start = position.get(inbox.id);
        if (!start) {
          const profile = await gmail.users.getProfile({ userId: 'me' });
          position.set(inbox.id, String(profile.data.historyId));
          summary.initialized += 1;
          continue;
        }
        const res = await gmail.users.history.list({ userId: 'me', startHistoryId: start, historyTypes: ['messageAdded'],
          labelId: 'INBOX', maxResults: 100 });
        const added = (res.data.history || []).flatMap(h => h.messagesAdded || [])
          .filter(item => {
            const labels = item.message?.labelIds || [];
            return labels.includes('INBOX') && !labels.includes('SENT') && !labels.includes('DRAFT');
          });
        let counted = added.length;
        if (typeof isReplyCandidate === 'function') {
          counted = 0;
          for (const item of added) {
            if (await counts(gmail, inbox, item)) counted += 1;
            else summary.nonLead += 1;
          }
        }
        summary.newInbound += counted + (res.data.nextPageToken ? 1 : 0);
        if (res.data.historyId) pending.set(inbox.id, String(res.data.historyId));
      } catch (error) {
        summary.errors += 1;
        const status = Number(error.code || error.status || error.response?.status);
        if (status === 404) position.delete(inbox.id);   // history expired: re-initialize next time
        log(`[fast-reply] probe ${inbox.id} failed: ${status || error.message}`);
      }
    }
    if (summary.nonLead) log(`[fast-reply] ${summary.nonLead} new message(s) not from a lead; left for the :15/:45 check-only pass`);
    return summary;
  };
}

module.exports = { createReplyProbe };
