'use strict';

/**
 * Read-only scan of stored inbound replies for explicit opt-outs (owner request
 * 2026-11-29: "scan all past inbound replies with the new rule").
 *
 * Every stored reply of every client and campaign is re-read from the
 * prospect's own words, through recordedTerminalReply: the same function the
 * agent's replay uses, so a quoted copy of our own footer cannot produce an
 * opt-out here either. A reply the canonical classifier calls an unsubscribe is
 * reported with what the lead looks like today.
 *
 * It writes nothing and decides nothing. A lead that still needs suppressing is
 * suppressed by a person through the dashboard's manual unsubscribe
 * (PATCH /api/coldemail/:id/stage "Unsubscribed"), which is allowed on an
 * archived lead and writes the global Suppression row.
 *
 * Pure: leads, ledger rows and the Suppression list in, a report out.
 */

const { LEGACY_REPLY_EVENT_TYPES, explicitOptOutSignal } = require('./canonical-reply');
const { recordedTerminalReply } = require('./inbound-reply-guard');
const { isArchivedLead } = require('./lead-archive');

const EXCERPT_LIMIT = 160;
const bareId = value => String(value || '').replace(/^CE-/, '').trim();
const metadataOf = row => {
  if (row?.metadata && typeof row.metadata === 'object') return row.metadata;
  try { return JSON.parse(row?.metadata || '{}') || {}; } catch (_) { return {}; }
};

/**
 * The provider message a ledger row records, or ''. A reply event with no
 * provider message is not the prospect's text (a hand-corrected classification
 * is stored as a reply event whose content is the person's own note).
 */
function providerMessageIdOf(row) {
  const meta = metadataOf(row);
  const fromEvent = /^gmail-reply:/.test(String(row.eventId || '')) ? String(row.eventId).replace(/^gmail-reply:/, '') : '';
  return String(meta.gmailMessageId || meta.providerMessageId || row.providerMessageId || fromEvent || '').trim();
}

function scanStoredOptOuts({ leads = [], activities = [], suppressedEmails = new Set() } = {}) {
  const listed = suppressedEmails instanceof Set ? suppressedEmails : new Set(suppressedEmails || []);
  const byId = new Map(leads.map(lead => [bareId(lead.id), lead]));
  const seen = new Set();
  const items = [];
  const totals = { scanned: 0, withText: 0, withoutText: 0, unmatched: 0 };
  for (const row of activities) {
    if (!LEGACY_REPLY_EVENT_TYPES.includes(String(row.eventType || ''))) continue;
    const messageId = providerMessageIdOf(row);
    if (!messageId) continue;
    const leadId = bareId(row.sourceLeadId || row.leadId);
    const key = `${leadId}:${messageId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const lead = byId.get(leadId);
    if (!lead) { totals.unmatched += 1; continue; }
    totals.scanned += 1;
    if (!String(row.content || '').trim()) { totals.withoutText += 1; continue; }
    totals.withText += 1;
    const recorded = recordedTerminalReply(row, { currentEmail: lead.email });
    if (recorded.canonical.reason !== 'unsubscribe_request') continue;
    const notes = String(lead.notes || '');
    const email = String(lead.email || '').trim().toLowerCase();
    const onSuppressionList = Boolean(email) && listed.has(email);
    items.push({
      leadId, email: lead.email || '', company: lead.company || '',
      clientId: String(lead.clientId || '').trim() || 'scalelab', campaign: lead.campaign || '',
      stage: lead.stage || '', archived: isArchivedLead(lead),
      messageId, receivedAt: row.occurredAt || '', recordedEventType: row.eventType,
      signal: explicitOptOutSignal(recorded.text, { subject: String(row.subject || '') }) || recorded.canonical.signals?.[0] || '',
      excerpt: recorded.text.replace(/\s+/g, ' ').trim().slice(0, EXCERPT_LIMIT),
      onSuppressionList,
      unsubscribedTag: notes.includes('[REPLY: Unsubscribed]'),
      notInterestedTag: notes.includes('[REPLY: Not Interested]'),
      // Global suppression is the list. A lead that is only tagged still cannot
      // be mailed, but its address is not protected against a later re-import.
      action: onSuppressionList ? 'none' : 'suppress',
    });
  }
  const leadsNeedingSuppression = [...new Set(items.filter(item => item.action === 'suppress').map(item => item.leadId))];
  return {
    ...totals,
    optOutReplies: items.length,
    optOutLeads: new Set(items.map(item => item.leadId)).size,
    needSuppression: leadsNeedingSuppression.length,
    leadsNeedingSuppression,
    items: items.sort((a, b) => String(a.receivedAt).localeCompare(String(b.receivedAt))),
  };
}

module.exports = { scanStoredOptOuts, providerMessageIdOf };
