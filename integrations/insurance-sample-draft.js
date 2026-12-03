'use strict';
// The one Gmail call of the Insurance Campaign 1 sample list: create a DRAFT
// (never send) with the PDF attached, in the reply thread when there is one.
// Used by the reply trigger (outreach-agent.js) and the dashboard button
// (insurance-sample-route.js). test/same-touch-recovery.test.js pins this line
// as the sample list's only drafts.create site.
const { buildDraftRawWithAttachments } = require('./email-alternative');

async function createSampleDraft(gmail, { fromEmail, fromName, to, subject, body, attachments, inbound = null }) {
  const raw = buildDraftRawWithAttachments({ fromEmail, fromName, to, subject, body, attachments,
    inReplyTo: inbound?.rfcMessageId || '', references: inbound?.rfcMessageId || '' });
  const message = { raw, ...(inbound?.threadId ? { threadId: inbound.threadId } : {}) };
  const response = await gmail.users.drafts.create({ userId: 'me', requestBody: { message } });
  return { id: response.data?.id || null };
}

module.exports = { createSampleDraft };
