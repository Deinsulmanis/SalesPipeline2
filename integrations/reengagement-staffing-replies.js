'use strict';

/**
 * Re-engagement Staffing Campaign reply handling (owner brief 2026-12-11, launch
 * blocker 4): the three answers the copy asks for.
 *
 *   Email 2's p.s.: reply "more info" and i'll show you how many employers
 *                   are hiring your roles there.
 *   Email 3:        is landing new employer accounts a priority for q1?
 *                   a "yes" or "no" is all i need.
 *
 *   "more info"  INTERESTED. The lead is promoted to the Sales Pipeline as hot
 *                and a person answers with the employer-demand count for the
 *                lead's metro. Nothing is sent automatically.
 *   "yes"        INTERESTED. Promoted as hot; a person answers to book the call.
 *                Nothing is sent automatically.
 *   "no"         NOT_INTERESTED: the existing negative close (sticky
 *                [REPLY: Not Interested], the sequence stops). Nothing is sent.
 *
 * Every other reply keeps the generic classification and goes to a person.
 *
 * No automated reply is approved for this copy: the staffing auto-responses
 * (qualification question, landing page) and the question auto-answer carry
 * the first campaign's offer, not this one's. So every automated response this
 * campaign's leads would get is turned into human review here, and the final
 * gate refuses the automated reply purpose for them as a backstop
 * (reengagementStaffingSendBlock). A person's own reply (human_reply) is allowed.
 *
 * Recognition reads ONLY the prospect's own words (ownReplyText /
 * stripQuotedReply, as every reply path does) and only when the WHOLE message
 * is the answer: an optional greeting line, the answer on the first line, and
 * then nothing but a signature. Our own copy contains "more info", "yes" and
 * "no" in quotes, so a reply with any quoted text left in it never matches and
 * falls through to the generic path and a person. A line after the answer
 * that says no, stop or the like ("yes / no more emails") is not a signature,
 * so that reply goes to a person too. Only an open upstream label (none,
 * NEEDS_HUMAN, QUESTION, INTERESTED, SEND_INFO) is relabelled: an opt-out, a
 * rejection, a wrong person, an already-handled note, an auto-reply or a
 * meeting request keeps its own.
 *
 * Pure: no I/O.
 */

const { isReengagementStaffingMarked } = require('./reengagement-staffing-campaign');
const { readReengagementStaffingProfile } = require('./reengagement-staffing-profile');
const { METRO_FALLBACK } = require('./reengagement-staffing-copy');

const INTENT = Object.freeze({ MORE_INFO: 'more_info', YES: 'yes', NO: 'no' });

// Device and mail-app sign-offs ("Sent from my iPhone"), removed before reading.
const DEVICE_SIGNATURES = [
  /\bsent (?:from|via|using|with) (?:my |the |a |an )?[^\n]{1,80}/gi,
  /\bget outlook for [^\n]{1,80}/gi,
];
const GREETING_LINE = /^(?:hi|hello|hey|dear|good (?:morning|afternoon|evening))\b[^\n]{0,40}$/i;
const PADDING = '(?:please|pls|plz|thanks|thank you|thx|ty|ok|okay|regards|best|cheers|deins|sir)';
const ANSWERS = Object.freeze([
  [INTENT.MORE_INFO, new RegExp(`^(?:${PADDING} )*(?:yes )?(?:(?:send |send me |id like |i would like |i want |give me )?(?:some )?more (?:info|information|details)|info please)(?: ${PADDING})*$`)],
  [INTENT.NO, new RegExp(`^(?:${PADDING} )*(?:no|nope|nah|no thanks|no thank you|not interested|no not interested|not a priority|no its not|no it is not|its not)(?: ${PADDING})*$`)],
  [INTENT.YES, new RegExp(`^(?:${PADDING} )*(?:yes|yeah|yep|yup|yes it is|it is|absolutely|definitely|of course|sure|sure thing|yes please|im interested|i am interested|interested|yes interested|lets chat|lets talk)(?: ${PADDING})*$`)],
]);
// What may follow the answer: a signature (name, title, company, phone,
// address, link). A question or a sentence means the prospect said more than
// the bare answer, and a person reads it.
const MAX_SIGNATURE_LINES = 10;
const MAX_SIGNATURE_CHARS = 600;
// A signature never says no, stop or anything like it: a line after the answer
// with any of these words ("yes / no more emails", "sure / wrong person") is
// not a bare answer, and a person reads it. Failing closed costs only a
// manual read.
const SIGNATURE_REFUSED = /\b(?:no|not|nope|nah|never|stop|stopped|cease|quit|unsubscribe|unsub|remove|removed|opt|optout|list|leave|alone|wrong|longer|left|retired|spam|block|report|dont|don't|do not|cant|can't|cannot|wont|won't|but|however|already|maybe|later|busy|off)\b/i;
const signatureLike = lines => lines.length <= MAX_SIGNATURE_LINES
  && lines.join('\n').length <= MAX_SIGNATURE_CHARS
  && lines.every(line => !line.includes('?') && line.split(/\s+/).filter(Boolean).length <= 8
    && !/^(?:>|on .+ wrote:?$)/i.test(line) && !SIGNATURE_REFUSED.test(line.replace(/[’]/g, "'")));

const RELABELLED_UPSTREAM = Object.freeze(['', 'NEEDS_HUMAN', 'QUESTION', 'INTERESTED', 'SEND_INFO']);

/** The bare answer the whole message gives ('more_info' / 'yes' / 'no'), or ''. Pure. */
function reengagementReplyIntent(text) {
  let cleaned = String(text || '').replace(/\r/g, '');
  for (const pattern of DEVICE_SIGNATURES) cleaned = cleaned.replace(pattern, '\n');
  const lines = cleaned.split('\n').map(line => line.trim()).filter(Boolean);
  if (lines.length > 1 && GREETING_LINE.test(lines[0])) lines.shift();
  if (!lines.length) return '';
  const head = lines[0].toLowerCase().replace(/[’']/g, '').replace(/[^a-z\s]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!head) return '';
  const answer = ANSWERS.find(([, pattern]) => pattern.test(head));
  if (!answer) return '';
  return signatureLike(lines.slice(1)) ? answer[0] : '';
}

function metroOf(lead) {
  const read = readReengagementStaffingProfile(lead);
  return read.ok ? read.vars.metro : METRO_FALLBACK;
}

/**
 * The campaign's overlay on the reply pass's classification, or null.
 * Same shape as overlayStaffingReplyClassification: { overlay, classification,
 * intent, canonical, confidence, reason }. Never relabels UNSUBSCRIBE or
 * NOT_INTERESTED, and returns null for every lead outside the campaign.
 */
function overlayReengagementReply({ text = '', lead = {}, classification = '' } = {}) {
  if (!isReengagementStaffingMarked(lead)) return null;
  const upstream = String(classification || '').trim().toUpperCase();
  // Only an open label is relabelled. An opt-out, a rejection, a wrong person,
  // an already-handled note, an auto-reply or a meeting request keeps its own.
  if (!RELABELLED_UPSTREAM.includes(upstream)) return null;
  const intent = reengagementReplyIntent(text);
  if (!intent) return null;
  if (intent === INTENT.NO) {
    return {
      overlay: true, classification: 'NOT_INTERESTED', intent, confidence: 95,
      canonical: { state: 'negative', confidence: 'high', signals: ['reengagement_no'] },
      reason: 'answered "no" to the Re-engagement Staffing Campaign',
    };
  }
  return {
    overlay: true, classification: 'INTERESTED', intent, confidence: 95,
    canonical: { state: 'positive', confidence: 'high', signals: ['expressed_interest', `reengagement_${intent}`] },
    reason: intent === INTENT.MORE_INFO
      ? 'asked for "more info" on the Re-engagement Staffing Campaign'
      : 'answered "yes" to the Re-engagement Staffing Campaign',
  };
}

/** What the person answering should do, for the draft and the review queue. */
function reengagementHumanReplyReason(lead = {}, intent = '') {
  if (intent === INTENT.MORE_INFO) {
    return `Re-engagement Staffing Campaign: asked for "more info" — reply by hand with how many employers are hiring their roles in ${metroOf(lead)}`;
  }
  if (intent === INTENT.YES) {
    return 'Re-engagement Staffing Campaign: answered "yes" (new employer accounts are a q1 priority) — reply by hand to book the call';
  }
  return 'Re-engagement Staffing Campaign replies are answered by a person: no automated response is approved for this copy';
}

/**
 * The reply policy for a campaign lead: any automated send becomes human
 * review with the reason above. Other leads' policy is returned unchanged.
 */
function reengagementReplyPolicy(lead = {}, policy = {}, { intent = '' } = {}) {
  if (!isReengagementStaffingMarked(lead) || !policy || !policy.send) return policy;
  return { ...policy, action: 'HUMAN_REVIEW', send: false, reason: reengagementHumanReplyReason(lead, intent) };
}

module.exports = {
  INTENT, RELABELLED_UPSTREAM, reengagementReplyIntent, overlayReengagementReply, reengagementHumanReplyReason, reengagementReplyPolicy,
};
