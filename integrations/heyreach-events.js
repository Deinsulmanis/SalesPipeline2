'use strict';
/**
 * heyreach-events.js: PURE helpers for HeyReach (LinkedIn) webhooks. No I/O.
 *
 * Webhook authentication, payload normalisation, the idempotency key, the
 * prospect's own reply text, and the canonical activity rows (channel
 * "linkedin") that go on a lead's timeline.
 *
 * HeyReach webhooks are configured with a URL only (Integrations -> Webhooks),
 * and HeyReach does not sign deliveries. The shared secret therefore travels in
 * the URL (?token=...). A header secret and an HMAC of the raw body are also
 * accepted, for a relay that can add them. With no secret configured every
 * delivery is refused.
 */

const crypto = require('node:crypto');

const CHANNEL = 'linkedin';
const PROVIDER = 'heyreach';
const CLIENT_ID = 'scalelab';
const MIN_SECRET_LENGTH = 16;
const MAX_REPLY_CHARS = 4000;

// HeyReach event -> the activity type written to the lead timeline.
const EVENT_TYPES = Object.freeze({
  connection_request_sent: 'linkedin_connection_request_sent',
  connection_request_accepted: 'linkedin_connection_request_accepted',
  message_reply_received: 'linkedin_message_reply',
  inmail_reply_received: 'linkedin_inmail_reply',
  // Tracking only (linkedin_outreach status): our own message or InMail went out.
  message_sent: 'linkedin_message_sent',
  inmail_sent: 'linkedin_inmail_sent',
});
const SUPPORTED_EVENTS = Object.freeze(Object.keys(EVENT_TYPES));
const REPLY_EVENTS = Object.freeze(['message_reply_received', 'inmail_reply_received']);
const SENT_EVENTS = Object.freeze(['message_sent', 'inmail_sent']);
const TIMELINE_EVENT_TYPES = Object.freeze(Object.values(EVENT_TYPES));
const REPLY_TASK_EVENT = 'linkedin_reply_task';

const sha256 = value => crypto.createHash('sha256').update(String(value), 'utf8').digest();
const hex = value => crypto.createHash('sha256').update(String(value), 'utf8').digest('hex');
const text = value => (value === null || value === undefined ? '' : String(value)).trim();
const clean = (value, max = 200) => text(value).replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '').replace(/\s+/g, ' ').slice(0, max);
const normalizeEmail = value => text(value).toLowerCase();
const looksLikeEmail = value => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);

/** Constant-time comparison that does not leak the length of either side. */
function secretsEqual(supplied, expected) {
  return crypto.timingSafeEqual(sha256(supplied), sha256(expected));
}

function header(headers, name) {
  if (!headers) return '';
  if (typeof headers.get === 'function') return text(headers.get(name));
  const value = headers[name] ?? headers[name.toLowerCase()];
  return text(Array.isArray(value) ? value[0] : value);
}

/**
 * Is this delivery authentic? { ok, method } or { ok: false, reason }.
 * Order: HMAC of the raw body, a secret header, then the URL token.
 */
function verifyWebhookAuth({ rawBody, headers = {}, query = {}, secret } = {}) {
  const expected = text(secret);
  if (expected.length < MIN_SECRET_LENGTH) return { ok: false, reason: 'secret_unconfigured' };
  const signature = header(headers, 'x-heyreach-signature').replace(/^sha256=/i, '');
  if (signature) {
    if (!Buffer.isBuffer(rawBody)) return { ok: false, reason: 'signature_needs_raw_body' };
    const computed = crypto.createHmac('sha256', expected).update(rawBody).digest('hex');
    return secretsEqual(signature.toLowerCase(), computed) ? { ok: true, method: 'signature' } : { ok: false, reason: 'bad_signature' };
  }
  const bearer = header(headers, 'authorization').match(/^Bearer\s+(.+)$/i);
  const supplied = header(headers, 'x-heyreach-secret') || header(headers, 'x-webhook-secret') || (bearer ? bearer[1].trim() : '');
  if (supplied) return secretsEqual(supplied, expected) ? { ok: true, method: 'header' } : { ok: false, reason: 'bad_secret' };
  const token = text(Array.isArray(query.token) ? query.token[0] : query.token);
  if (token) return secretsEqual(token, expected) ? { ok: true, method: 'token' } : { ok: false, reason: 'bad_token' };
  return { ok: false, reason: 'no_credentials' };
}

/** "CONNECTION_REQUEST_SENT", "Connection Request Sent" and "connection_request_sent" are one event. */
function normalizeEventType(value) {
  return text(value).toLowerCase().replace(/[\s-]+/g, '_').replace(/[^a-z0-9_]/g, '');
}

/**
 * A LinkedIn member profile URL reduced to its stable key, "linkedin.com/in/<slug>".
 * Scheme, "www" or a country subdomain, case, a trailing slash, query and
 * fragment are not part of a profile's identity. '' when it is not a member
 * profile URL (company pages, Sales Navigator leads, anything else).
 */
function profileKey(url) {
  let raw = text(url);
  if (!raw) return '';
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) raw = `https://${raw}`;
  let parsed;
  try { parsed = new URL(raw); } catch (_) { return ''; }
  if (!/^https?:$/.test(parsed.protocol)) return '';
  const host = parsed.hostname.toLowerCase();
  if (host !== 'linkedin.com' && !/^([a-z]{2,3}|www)\.linkedin\.com$/.test(host)) return '';
  const match = parsed.pathname.match(/^\/in\/([^/]+)\/?$/i);
  if (!match) return '';
  let slug = match[1];
  try { slug = decodeURIComponent(slug); } catch (_) { /* keep the raw slug */ }
  slug = slug.trim().toLowerCase();
  return slug && !/\s/.test(slug) ? `linkedin.com/in/${slug}` : '';
}

/** The canonical URL for a key: what is sent to HeyReach and shown as a link. */
function profileUrlFromKey(key) {
  return /^linkedin\.com\/in\/[^/\s]+$/.test(String(key || '')) ? `https://www.${key}` : '';
}

function isoOrEmpty(value) {
  const ms = Date.parse(text(value));
  return Number.isFinite(ms) ? new Date(ms).toISOString() : '';
}

/**
 * The prospect's own words, and nothing else. recent_messages mixes both
 * directions; only is_reply rows are the prospect's. The text is the run of
 * reply messages after our last outbound message, so a classifier never reads
 * anything we wrote.
 */
function ownReplyText(messages) {
  const rows = (Array.isArray(messages) ? messages : [])
    .filter(row => row && typeof row === 'object')
    .map((row, index) => ({
      mine: row.is_reply !== true,
      at: Date.parse(text(row.creation_time)), index,
      body: text(row.message) || text(row.voice_note && row.voice_note.transcript),
    }))
    .sort((a, b) => (Number.isFinite(a.at) && Number.isFinite(b.at) && a.at !== b.at ? a.at - b.at : a.index - b.index));
  const run = [];
  for (let i = rows.length - 1; i >= 0 && !rows[i].mine; i -= 1) run.unshift(rows[i]);
  // Our message is the newest row: fall back to the newest reply there is.
  const chosen = run.length ? run : rows.filter(row => !row.mine).slice(-1);
  const body = chosen.map(row => row.body).filter(Boolean).join('\n').slice(0, MAX_REPLY_CHARS);
  const last = chosen[chosen.length - 1];
  return { text: body, at: last && Number.isFinite(last.at) ? new Date(last.at).toISOString() : '' };
}

/**
 * Addresses to match a lead by, most trustworthy first: the `email` custom
 * field (exactly what this CRM pushed), then the addresses on the HeyReach
 * lead, and last the one HeyReach found by its own enrichment.
 */
function leadEmails(lead) {
  const found = [];
  const add = value => { const email = normalizeEmail(value); if (looksLikeEmail(email) && !found.includes(email)) found.push(email); };
  for (const list of Array.isArray(lead.lists) ? lead.lists : []) {
    const fields = list && typeof list.custom_fields === 'object' && list.custom_fields ? list.custom_fields : {};
    for (const [name, value] of Object.entries(fields)) if (/^e[-_ ]?mail(_address)?$/i.test(name)) add(value);
  }
  add(lead.custom_email); add(lead.email_address); add(lead.enriched_email);
  return found;
}

/**
 * HeyReach payload -> the fields this integration uses. `supported` is false
 * for any event type other than the four handled; nothing else is read then.
 */
function normalizeWebhookEvent(payload, { receivedAt = new Date() } = {}) {
  const body = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : {};
  const type = normalizeEventType(body.event_type || body.eventType || body.type);
  if (!SUPPORTED_EVENTS.includes(type)) return { supported: false, type };
  const lead = body.lead && typeof body.lead === 'object' ? body.lead : {};
  const campaign = body.campaign && typeof body.campaign === 'object' ? body.campaign : {};
  const sender = body.sender && typeof body.sender === 'object' ? body.sender : {};
  const isReply = REPLY_EVENTS.includes(type);
  const reply = isReply ? ownReplyText(body.recent_messages) : { text: '', at: '' };
  const url = text(lead.profile_url || lead.profileUrl);
  const key = profileKey(url);
  const first = clean(lead.first_name, 80);
  const last = clean(lead.last_name, 80);
  // What the event itself says about when it happened. Empty when it says
  // nothing: the receive time is used for display only, never for the key.
  const statedAt = reply.at || isoOrEmpty(body.timestamp);
  // (For a sent event the event's own timestamp is its time; our text is never read.)
  return {
    supported: true, type, isReply,
    activityType: EVENT_TYPES[type],
    statedAt, occurredAt: statedAt || new Date(receivedAt).toISOString(),
    correlationId: clean(body.correlation_id, 80),
    conversationId: clean(body.conversation_id, 200),
    campaign: { id: clean(campaign.id, 40), name: clean(campaign.name, 200) },
    sender: { id: clean(sender.id, 40), name: clean(sender.full_name, 120) },
    lead: {
      heyreachId: clean(lead.id, 80), profileUrl: profileUrlFromKey(key) || clean(url, 300), profileKey: key,
      firstName: first, lastName: last, fullName: clean(lead.full_name, 160) || `${first} ${last}`.trim(),
      company: clean(lead.company_name, 200), position: clean(lead.position, 200), emails: leadEmails(lead),
    },
    replyText: reply.text,
  };
}

/**
 * One key per real-world event, however many times HeyReach delivers it and
 * whichever webhook delivered it. A connection request is sent, and accepted,
 * once per lead per campaign per sender. A reply is one message in one
 * conversation.
 */
function eventKey(event) {
  const who = event.lead.profileKey || (event.lead.heyreachId && `member:${event.lead.heyreachId}`)
    || event.lead.emails[0] || `anon:${event.correlationId}`;
  // A campaign can message one lead several times, so a sent message is
  // identified by its time as well.
  const parts = event.isReply
    ? ['reply', event.type, event.conversationId || who, who, event.statedAt, hex(event.replyText)]
    : SENT_EVENTS.includes(event.type)
      ? ['sent', event.type, event.campaign.id, who, event.sender.id, event.statedAt]
      : ['connection', event.type, event.campaign.id, who, event.sender.id];
  return hex(JSON.stringify([PROVIDER, ...parts]));
}

// Reply classification -> what the owner reads.
const CLASSIFICATION_LABEL = Object.freeze({
  INTERESTED: 'interested', MEETING_REQUEST: 'wants a meeting', QUESTION: 'has a question', SEND_INFO: 'wants info',
  NOT_INTERESTED: 'not interested', UNSUBSCRIBE: 'opted out', OUT_OF_OFFICE: 'auto-reply', WRONG_PERSON: 'wrong person',
  NEEDS_HUMAN: 'needs a read', ALREADY_HANDLED: 'needs a read',
});
const OPT_OUT_CLASSIFICATIONS = Object.freeze({ UNSUBSCRIBE: 'unsubscribe', NOT_INTERESTED: 'not_interested' });

function baseMetadata(key, event, matchedBy) {
  return {
    channel: CHANNEL, provider: PROVIDER, clientId: CLIENT_ID, heyreachEventKey: key, heyreachEvent: event.type,
    heyreachCampaignId: event.campaign.id, heyreachCampaignName: event.campaign.name,
    linkedinProfileUrl: event.lead.profileUrl, linkedinSender: event.sender.name, matchedBy: matchedBy || '',
  };
}

/** The canonical activity row for one matched HeyReach event. Stable id, so it is appended once. */
function timelineActivity({ key, event, lead, matchedBy, classification = '', held = false, optOut = '' }) {
  const subject = {
    connection_request_sent: 'LinkedIn connection request sent',
    connection_request_accepted: 'LinkedIn connection request accepted',
    message_reply_received: 'LinkedIn reply received',
    inmail_reply_received: 'LinkedIn InMail reply received',
    message_sent: 'LinkedIn message sent',
    inmail_sent: 'LinkedIn InMail sent',
  }[event.type];
  return {
    eventId: `heyreach:${key.slice(0, 40)}`, leadId: `CE-${lead.id}`, sourceLeadId: lead.id,
    email: text(lead.email), company: text(lead.company), eventType: event.activityType,
    occurredAt: event.occurredAt, subject, content: event.isReply ? event.replyText : '',
    metadata: JSON.stringify({ ...baseMetadata(key, event, matchedBy),
      ...(event.isReply ? { classification, heldOnReply: held, optOutApplied: optOut || '', requiresHumanAttention: true } : {}) }),
  };
}

/** The human task a LinkedIn reply creates. Never auto-sent: a person answers in HeyReach or LinkedIn. */
function replyTaskActivity({ key, event, lead, matchedBy, classification = '' }) {
  return {
    eventId: `heyreach-task:${key.slice(0, 40)}`, leadId: `CE-${lead.id}`, sourceLeadId: lead.id,
    email: text(lead.email), company: text(lead.company), eventType: REPLY_TASK_EVENT,
    occurredAt: event.occurredAt, subject: 'LinkedIn reply task: answer in HeyReach or LinkedIn', content: '',
    metadata: JSON.stringify({ ...baseMetadata(key, event, matchedBy), classification, owner: 'human', autoSendAllowed: false,
      dueAt: event.occurredAt, sourceEventId: `heyreach:${key.slice(0, 40)}`, campaign: text(lead.campaign) }),
  };
}

/** The phrase that goes in the owner SMS where an email reply names its intent. */
function alertIntent(classification) {
  const label = CLASSIFICATION_LABEL[classification];
  return label ? `on LinkedIn: ${label}` : 'on LinkedIn';
}

module.exports = {
  CHANNEL, PROVIDER, CLIENT_ID, MIN_SECRET_LENGTH, MAX_REPLY_CHARS,
  EVENT_TYPES, SUPPORTED_EVENTS, REPLY_EVENTS, SENT_EVENTS, TIMELINE_EVENT_TYPES, REPLY_TASK_EVENT,
  CLASSIFICATION_LABEL, OPT_OUT_CLASSIFICATIONS,
  verifyWebhookAuth, normalizeEventType, profileKey, profileUrlFromKey, ownReplyText,
  normalizeWebhookEvent, eventKey, timelineActivity, replyTaskActivity, alertIntent, normalizeEmail,
};
