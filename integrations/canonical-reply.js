'use strict';
/**
 * canonical-reply.js — what a reply actually IS. PURE.
 * ─────────────────────────────────────────────────────────────────────────────
 * The CRM previously answered "did this lead reply, and how did they feel?" by
 * reading `[REPLY: ...]` tags out of a notes column, and — when no tag existed —
 * by looking at the lead's CRM stage. That second path is the dangerous one: a
 * stage records what a human did to a row, not what a prospect said. Two real
 * production leads are classified Negative today with no reply evidence of any
 * kind, purely because someone once set their stage to "Unsubscribed".
 *
 * This module replaces guessing with evidence. It answers three questions and
 * refuses to answer any of them without something to point at:
 *
 *   1. Is there trustworthy evidence a reply happened at all?
 *   2. If so, was it a human or a machine?
 *   3. If human, what is the COMMERCIAL intent — not the sentiment?
 *
 * Point 3 matters more than it sounds. A prospect who calls AI email "obviously
 * robotic garbage" and then asks for pricing and a trial is a live opportunity,
 * not a rejection. The old classifier matched "not interested" anywhere in the
 * text and stopped reading. Buying intent therefore outranks negative wording
 * here, deliberately and by design.
 *
 * Nothing in this file performs I/O, mutates a lead, or rewrites history.
 */

// ── CANONICAL STATES ────────────────────────────────────────────────────────
// Deliberately small. Every value is something we can defend from evidence.
const REPLY_STATE = Object.freeze({
  POSITIVE: 'positive',                       // genuine human, commercial intent
  NEGATIVE: 'negative',                       // genuine human, explicit rejection/opt-out
  NEEDS_HUMAN: 'needs_human',                 // genuine human, needs a person to read it
  AUTOMATED_REPLY: 'automated_reply',         // a machine answered, not a person
  CONTACT_CHANGE_REVIEW: 'contact_change_review', // "we moved, write to X instead"
  UNKNOWN: 'unknown',                         // insufficient evidence — NOT a sentiment
});

// Why a machine answered. Useful because a temporary closure is a "come back
// later", while a mailbox migration is a "this address is dead".
const AUTOMATED_SUBTYPE = Object.freeze({
  AUTORESPONDER: 'autoresponder',             // generic "we got your message"
  OUT_OF_OFFICE: 'out_of_office',             // a person is away
  TEMPORARY_CLOSURE: 'temporary_closure',     // the business is shut for a period
  MAILBOX_MIGRATION: 'mailbox_migration',     // the mailbox itself is going away
  CONTACT_DEPARTED: 'contact_departed',       // the person left; the mailbox only forwards
});

// Why a human message still needs a person. Kept short on purpose.
const NEEDS_HUMAN_REASON = Object.freeze({
  FORWARDED_TO_DECISION_MAKER: 'forwarded_to_decision_maker',
  // A human handed us a specific decision-maker address. Distinct from a
  // generic "we'll forward it" because it creates a concrete, reviewable next
  // step — and because nothing may ever mail that address automatically.
  DECISION_MAKER_CONTACT_SUPPLIED: 'decision_maker_contact_supplied',
  QUESTION_OR_OBJECTION: 'question_or_objection',
  ADMINISTRATIVE_RESPONSE: 'administrative_response',
  // "Not now, we'll come back to you." The intent is CLEAR, just not actionable
  // yet, so calling it unclear_intent was wrong. Added as a reason rather than
  // a seventh reply state: the message is still a human reply needing a person,
  // and what changes is only what we should DO about it.
  DEFERRED_TIMING: 'deferred_timing',
  // Existing provider / internal BD / already covered. Not a rejection and not
  // interest — a person needs to read it, and automation must not promote.
  ALREADY_HANDLED: 'already_handled',
  UNCLEAR_INTENT: 'unclear_intent',
});

// Where a classification came from. The whole point of this pass is that these
// stay distinguishable forever rather than collapsing into one opaque category.
const EVIDENCE_SOURCE = Object.freeze({
  MANUAL_OVERRIDE: 'manual_override',         // a human explicitly corrected it
  CANONICAL_ACTIVITY: 'canonical_activity',   // a stored inbound-reply event
  LEGACY_TAG: 'legacy_tag',                   // a historical [REPLY: ...] note
  NONE: 'none',                               // nothing to point at
});

// Bumped whenever the rules below change meaning, so a stored classification
// can always be traced to the logic that produced it.
const CLASSIFIER_VERSION = 'reply_v5_unmonitored_mailbox';

/**
 * The instant canonical reply ingestion became LIVE in production.
 *
 * This is a historical fact, not a setting, so it is committed to source rather
 * than left to an environment variable that could be lost on a restart or a new
 * environment. It is the moment Railway deployment
 * 69810784-33d6-4a77-a5f5-659ff18510d7 (commit a190c22, "classify replies from
 * evidence instead of CRM state") reached SUCCESS and began serving:
 *
 *   git commit a190c22   2026-08-27T23:33:39Z
 *   build started        2026-08-27T23:33:57.290Z
 *   reached SUCCESS      2026-08-27T23:34:39.552Z   <- the boundary
 *
 * The SUCCESS instant is used, not the commit or build-start time: until the
 * deployment was actually serving, replies were processed by the OLD code,
 * which had no canonical writer at all. Choosing the latest of the three is
 * also the conservative choice — it can only ever suppress a false ingestion
 * failure, never invent one.
 *
 * An env override exists for tests and for future re-deployments of the writer.
 */
const CANONICAL_REPLY_BOUNDARY = '2026-08-27T23:34:39.552Z';

/**
 * Resolve the boundary, failing SAFE.
 *
 * Semantics are strict: a reply counts as post-boundary only when it occurred
 * STRICTLY AFTER the boundary instant. A reply landing exactly on it is
 * ambiguous — it could have been handled by either build — so it is treated as
 * historical. Ambiguity must never manufacture an ingestion failure.
 *
 * An unparseable override is reported rather than silently ignored, because a
 * boundary that quietly stops working would disable the detection it exists for.
 */
function resolveCanonicalReplyBoundary(override) {
  const raw = override === undefined || override === null || override === ''
    ? CANONICAL_REPLY_BOUNDARY
    : String(override);
  const ms = Date.parse(raw);
  if (!Number.isFinite(ms)) {
    return { at: null, source: 'invalid', configured: raw, error: `"${raw}" is not a parseable timestamp` };
  }
  return {
    at: new Date(ms).toISOString(),
    source: override ? 'override' : 'built_in',
    configured: raw, error: null,
  };
}

/** Strictly after the boundary. Equal instants are historical (fail safe). */
function isAfterBoundary(occurredAt, boundaryAt) {
  if (!boundaryAt) return false;
  const at = Date.parse(occurredAt || '');
  if (!Number.isFinite(at)) return false;   // no timestamp -> cannot be proven post-boundary
  return at > Date.parse(boundaryAt);
}

const GENUINE_HUMAN_STATES = Object.freeze([
  REPLY_STATE.POSITIVE, REPLY_STATE.NEGATIVE, REPLY_STATE.NEEDS_HUMAN,
]);

const lower = value => String(value || '').toLowerCase();

// ── IDENTITY ────────────────────────────────────────────────────────────────

/**
 * Is this address structurally usable as a reply identity?
 *
 * Production contains `-687-1887silverspringsspa@gmail.com` — a phone number
 * fused onto a mailbox name by an import. Mail to it goes nowhere, so anything
 * "matched" through it is fiction. A malformed address must never be allowed to
 * manufacture reply evidence, so this is checked before any classification.
 */
function malformedEmailReason(email) {
  const value = String(email || '').trim();
  if (!value) return 'no email address';
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) return 'not a syntactically valid address';
  const localPart = value.split('@')[0];
  // A real local part does not begin with punctuation, and an import that
  // concatenated a phone number leaves a long digit run at the front.
  if (/^[^a-z0-9]/i.test(localPart)) return 'local part starts with punctuation';
  if (/^\d{3,}/.test(localPart)) return 'local part starts with a digit run, likely a fused phone number';
  if (/\.\./.test(value)) return 'consecutive dots';
  return '';
}

const isUsableReplyIdentity = email => malformedEmailReason(email) === '';

// ── TEXT SIGNALS ────────────────────────────────────────────────────────────
// Each group is a list of [name, pattern] so a match can be REPORTED, not just
// acted on. Explaining a classification is as important as making it.

// A machine wrote this. Checked first: an autoresponder that happens to contain
// the word "pricing" is still an autoresponder.
const AUTOMATED_MARKERS = [
  ['auto_reply_phrase', /\b(?:this is an )?(?:auto(?:mated|matic)?[- ]?(?:reply|response|message)|autoreply)\b/i],
  ['do_not_reply', /\b(?:do not reply|no-?reply to this)\b/i],
  ['acknowledgement', /\b(?:we (?:have )?received your (?:message|email|inquiry)|thank you for (?:contacting|reaching out to) us)\b.*\b(?:will (?:get back|respond|reply)|as soon as)\b/is],
];

const OUT_OF_OFFICE_MARKERS = [
  ['ooo_phrase', /\b(?:out of (?:the )?office|on (?:vacation|holiday|leave|annual leave)|away from (?:my|the) (?:desk|office))\b/i],
  ['currently_away', /\b(?:i am|i'?m|we are|we'?re) (?:currently )?away\b/i],
  ['out_until', /\b(?:i am|i'?m|i will be|i'?ll be)?\s*(?:out|away)(?: of (?:the )?office)? until\b/i],
  ['away_period', /\baway this (?:week|month)\b/i],
  ['back_weekday', /\b(?:i(?:'| wi)ll be back|back(?: in (?:the )?(?:office|on))?) (?:on |next )?(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/i],
  ['automatic_reply_header', /\bautomatic reply\b/i],
];

// A closure claim requires the BUSINESS to be closed. A bare "back in the
// office" is NOT enough: a real prospect wrote "we will forward this to our
// office manager once she is back in the office next week", and treating that
// phrase as a closure notice classified a genuine human reply as a machine —
// which would have removed a live conversation from the genuine-reply count.
const TEMPORARY_CLOSURE_MARKERS = [
  ['closure_phrase', /\b(?:closed|clinic is closed|office is closed|shut(?:ting)? down|closure)\b.*\b(?:until|from|for|reopen|re-?open|back|resum)/is],
  ['break_phrase', /\b(?:summer|winter|holiday|christmas|seasonal) break\b/i],
];

// Deliberately narrow. An earlier, looser version matched "please use the
// emergency line" in a dental clinic's autoresponder and routed it to
// contact-change review — a redirect claim has to be about a MAILBOX.
const MAILBOX_MIGRATION_MARKERS = [
  ['no_longer_monitored', /\b(?:this (?:e-?mail|address|inbox) is no longer (?:monitored|in use|active)|we will no longer (?:reply|respond) from this)\b/i],
  // An unmonitored mailbox (2026-12-11): "Subject: Email not Monitored / This
  // email is not monitored." answered an Email 1 three seconds after it was
  // sent. Nobody reads the address, so it is the same dead end as "no longer
  // monitored": a contact-change review, never a person to text.
  ['not_monitored', /\b(?:e-?mail(?: address)?|address|inbox|mailbox|account)\s+(?:is\s+not|isn['’]t|is\s+un|not|un)\s*(?:being\s+)?monitored\b|\bunmonitored\s+(?:e-?mail|address|inbox|mailbox|account)\b/i],
  ['address_changed', /\b(?:new (?:e-?mail|email) address|(?:e-?mail|email) address has changed|we (?:have )?moved|now reach us at|(?:write to|contact) us at)\b/i],
];

// The person we wrote to has left. A real autoreply (2026-12-10, Campaign 4):
// "Thank you for your email. Please note that <name> has moved on from <company>
// as of 01/24/26. All emails are being forwarded to <name>, Controller. For
// general assistance ... please contact <name> (<address>)". Without this rule
// the forwarding line and the addresses made it a human referral, an urgent
// alert and a "needs you" text. Two halves are both required: a statement that
// the person left, and a sign that this is a notice rather than a conversation
// (a forwarding or redirect line, or an effective date). "We have moved on to
// another vendor" and "we no longer work with agencies" are refusals, not
// departures, and match neither half.
const DEPARTED_CONTACT_MARKERS = [
  ['moved_on', /\bhas moved on from\b/i],
  ['left_organization', /\b(?:has|have) (?:left|departed(?: from)?|retired from) (?:the |our |this )?(?:company|organi[sz]ation|firm|agency|business|practice)\b/i],
  // A named organisation: case-sensitive on purpose, so "has left early" or
  // "has left a message" never reads as a departure.
  ['left_named_organization', /\b[Hh]as (?:left|departed|retired from) [A-Z][\w&.'’-]*/],
  ['no_longer_with', /\b(?:is|was) no longer (?:with|employed (?:by|at|with)|working (?:at|for)) (?:the |our |this )?(?:company|organi[sz]ation|firm|agency|business|practice|us)\b/i],
  ['no_longer_with_named', /\b(?:is|was) no longer (?:with|employed (?:by|at|with)|working (?:at|for)) [A-Z]/],
  ['no_longer_employed', /\bno longer (?:employed|works) (?:here|at|by|for)\b/i],
];
const DEPARTURE_NOTICE_MARKERS = [
  ['mail_forwarded', /\b(?:e-?mails?|messages?|mail|correspondence|this (?:e-?mail|inbox|mailbox|account))\b.{0,40}?\b(?:(?:is|are|will be|being) (?:forwarded|redirected|routed)|forward(?:ed|ing)? to)\b/is],
  ['redirect', /\b(?:please (?:contact|reach out to|direct|email|send)|for (?:general |further |any )?(?:assistance|questions|inquiries|enquiries|help|matters)|in (?:her|his|their) absence|(?:her|his|their) (?:replacement|successor|responsibilities|duties))\b/i],
  ['effective_date', /\b(?:as of|effective|since)\s+(?:\d{1,2}[/.-]\d{1,2}[/.-]\d{2,4}|(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+\d{1,2}|\d{1,2}\s+(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*)/i],
];

// EXPLICIT commercial intent. This is the list that outranks negative wording,
// so it is restricted to things a buyer actually does — never vague positivity.
const BUYING_INTENT_MARKERS = [
  ['pricing', /\b(?:pricing|price|prices|how much|cost|quote|rates?|monthly fee|subscription cost)\b/i],
  ['trial', /\b(?:try it|test it|trial|test access|demo account|try this out|give it a (?:try|go)|see it in action)\b/i],
  ['how_it_works', /\b(?:how does (?:it|this) work|how would (?:it|this) work|what does it do|tell me more about how)\b/i],
  ['send_info', /\b(?:send (?:me )?(?:more )?(?:info|information|details)|more (?:info|information|details)|email me the details)\b/i],
  ['next_steps', /\b(?:next steps?|what(?:'?s| is) the next step|how do we (?:start|proceed)|where do we go from here)\b/i],
  ['meeting', /\b(?:book a (?:call|demo|meeting)|schedule (?:a )?(?:call|demo|meeting|something)|set up a (?:call|demo|meeting)|happy to (?:chat|talk|meet)|(?:can|could) we (?:chat|talk|meet)|(?:are you|when are you) (?:free|available)|what times? (?:are )?available|send (?:me )?(?:your )?calendar|let['’]?s (?:chat|talk|meet)|video call|zoom)\b/i],
  ['willing_to_evaluate', /\b(?:willing to (?:try|test|look|evaluate)|open to (?:trying|testing|seeing)|would consider|interested in seeing)\b/i],
  // A request for a proposal is the same evaluation step as asking for pricing.
  ['proposal', /\b(?:send (?:me |us |over )?(?:a |the |your )?proposal|(?:request|need|want|like) (?:a |the |your )?proposal)\b/i],
  // The prospect accepted the meeting invitation (Google / Outlook calendar
  // replies). Accepting a call is the strongest interest a reply can carry.
  ['meeting_accepted', /\bhas accepted (?:this|your|the) invitation\b|^accepted:\s.+@/im],
  // Plain expressed interest. The subject pattern is required so this can never
  // fire on "we are NOT interested" — the negation sits exactly where the
  // optional intensifier would be, so the match simply fails.
  ['expressed_interest', /\b(?:(?:i am|i'?m|we are|we'?re)\s+(?:very\s+|quite\s+|really\s+)?interested|yes,?\s+interested|tell me more|(?:sounds|looks) (?:good|great|interesting)|yes,?\s*please)\b/i],
];

// Explicit rejection. Note what is NOT here: criticism of AI, doubts about
// accents, worries about reliability. Those are objections, not refusals.
const REJECTION_MARKERS = [
  ['not_interested', /\b(?:not interested|no(?:t)? a fit|not for us|we'?re (?:all set|good)|no thank(?:s| you)|pass on this|we'?ll pass|we(?:'?re| are) not interested|we don'?t need this|do(?:n'?t| not) need this|not something we(?:'?re| are) looking for|we(?:'?re| are) not looking for this)\b/i],
  ['stop_contact', /\b(?:stop (?:emailing|contacting)|don'?t contact|do not contact|leave us alone)\b/i],
];

// An opt-out phrase is an opt-out wherever the prospect wrote it. Every entry is
// decided here, before any model is asked (owner decision 2026-11-29: "stop",
// "remove", "unsubscribe" and their common variants are an unsubscribe).
const UNSUBSCRIBE_MARKERS = [
  ['unsubscribe', /\b(?:unsubscribe|opt[- ]?out)\b/i],
  // "un-subscribe", "un subscribe", "unsub", "unsubscribed", "opting out",
  // "opt me out". Misspellings are matched separately (isUnsubscribeTypo).
  ['unsubscribe_variant', /\b(?:un[-\s]subscrib(?:e|ed|ing)|unsubscrib(?:ed|ing)|unsub)\b|\bopt(?:ing|ed)?[-\s](?:(?:me|us)[-\s])?out\b/i],
  ['remove_me', /\bremove me\b/i],
  ['take_me_off', /\btake me off\b/i],
  ['take_my_address_off', /\btake\s+(?:my|our)\s+(?:name|e-?mail(?:\s+address)?|address)\s+off\b/i],
  ['remove_my_address', /\b(?:remove|delete)\s+(?:my|our)\s+(?:name|e-?mail(?:\s+address)?|address|contact\s+info(?:rmation)?)\b/i],
  ['remove_from_list', /\bremove\s+(?:(?:this\s+(?:e-?mail|address)|my\s+(?:name|e-?mail|address))\s+)?from\s+(?:(?:your|the|this|all|any|future)\s+)?(?:(?:mailing|e-?mail|contact|distribution|marketing)\s+)?lists?\b/i],
  // "Please remove us from your mailing list." — the production phrasing that
  // the older `remove me` token missed, so the message fell through to Haiku
  // and was stored as needs_human instead of a hard opt-out.
  ['remove_us', /\b(?:please\s+)?(?:remove|take)\s+us(?:\s+(?:from|off))?\b/i],
  ['mailing_list', /\b(?:remove|take)\s+(?:me|us|my (?:name|email|address)|this (?:email|address))\s+(?:from|off)(?:\s+\w+){0,6}\s+(?:your\s+)?(?:mailing|email|contact)\s+list\b/i],
  ['stop_emailing', /\bstop\s+(?:e-?mailing|mailing|spamming)(?:\s+(?:me|us))?\b/i],
  // "Stop sending me these", "stop sending emails". An object is required: a
  // staffing agency also writes "we had to stop sending candidates there".
  ['stop_sending', /\bstop\s+sending\s+(?:me\b|us\b|(?:(?:these|this|those|your|any|more|the)\s+)*(?:e-?mails?|messages?|mail|spam|junk|solicitations?)\b|(?:these|this|those)\s*(?=[.!,;]|$))/im],
  ['dont_contact', /\b(?:please\s+)?don'?t contact me(?:\s+again)?\b/i],
  ['dont_email_again', /\b(?:don'?t|do not) email me(?:\s+again)?\b/i],
  ['do_not_contact_me', /\bdo not contact me\b/i],
];

// A human replied but routed the message onward rather than engaging.
const FORWARDED_MARKERS = [
  ['forwarded', /\b(?:forward(?:ed|ing)? (?:this |it |your (?:email|message) )?(?:on |along )?to|pass(?:ed|ing)? (?:this|it) (?:on )?to|will (?:let|tell)|when (?:she|he|they) (?:returns?|is back|are back)|office manager|practice manager|the owner|decision maker)\b/i],
];

// "Not right now, but keep us in mind." Deliberately narrow: a vague "later"
// is NOT enough on its own, because the operational answer (revisit) implies a
// commitment we should only make when the prospect actually made one.
const DEFERRAL_MARKERS = [
  ['will_reconnect', /\b(?:(?:will|we'?ll|I'?ll) (?:reach (?:back )?out|be in touch|get back to you|contact you|follow up)(?: (?:again|later|then|afterwards?))?|circle back (?:with you )?(?:later|then|once|next quarter))\b/i],
  ['not_right_now', /\b(?:not (?:right now|at (?:this|the) (?:time|moment))|now is not|timing (?:is|isn'?t) (?:not )?(?:right|good)|revisit (?:this )?(?:later|next)|check back)\b/i],
  ['after_milestone', /\b(?:once (?:that|this|we(?:'| a)?re|things|it) (?:has been |is |are )?(?:completed?|done|finished|settled|sorted|live)|after (?:we|our) [a-z ]{0,30}(?:complete|finish|launch|migrat|revamp))\b/i],
  ['maybe_next_month', /\bmaybe next month\b/i],
  ['reach_out_later', /\breach out later\b/i],
  ['check_back_weeks', /\bcheck back in a few weeks\b/i],
  ['circle_back_quarter', /\bcircle back next quarter\b/i],
  ['try_me_month', /\btry me in (?:january|february|march|april|may|june|july|august|september|october|november|december)\b/i],
];

const WRONG_PERSON_MARKERS = [
  ['wrong_person', /\b(?:wrong person|not the right person|i (?:don'?t|do not) handle|i'?m not the one who|i(?:'| a)m not the right person)\b/i],
  ['named_referral', /\b(?:talk to|speak (?:with|to)|you should speak with|send this to|contact)\s+(?!me\b|you\b|us\b)(?:our\s+)?(?:vp(?:\s+of\s+sales)?|vice president(?: of sales)?|business development director|branch manager|sales (?:director|manager)|bd (?:director|manager)|[A-Za-z][A-Za-z.'-]{1,30})\b/i],
  ['handles_this', /\b(?:[A-Za-z][A-Za-z.'-]{1,30}|our (?:branch manager|bd team|sales team|vp of sales|business development director)) handles this\b/i],
];

// Existing provider / internal team. Checked after buying intent so a pricing
// question still outranks "we already have a vendor", and after rejection so
// "not interested, we already have someone" stays a refusal.
const ALREADY_HANDLED_MARKERS = [
  ['already_have_someone', /\bwe already have someone doing this\b/i],
  ['already_use_company', /\bwe already use another (?:company|vendor|provider|agency)\b/i],
  ['already_do_outbound', /\bwe already do outbound\b/i],
  ['internal_team', /\b(?:we have an internal (?:sales|bd|business development) team|our (?:bd|sales|business development) team handles|internal (?:bd|sales|business development))\b/i],
  ['in_house', /\bwe handle this in[- ]house\b/i],
  ['already_covered', /\bwe(?:'?ve| have) already got this covered\b/i],
  ['already_have_doing', /\b(?:already have|already use|already doing).{0,60}(?:business development|biz dev|\bbd\b|sales (?:team|people)|outbound)\b/i],
];

const firstMatch = (markers, text) => {
  for (const [name, pattern] of markers) if (pattern.test(text)) return name;
  return '';
};

// ── EXPLICIT OPT-OUT ────────────────────────────────────────────────────────
// Three deterministic shapes, all read from the prospect's own words only:
//   1. an opt-out phrase anywhere (UNSUBSCRIBE_MARKERS);
//   2. a near-miss spelling of "unsubscribe" ("unsuscribe", "unsubcribe");
//   3. a bare command, "stop" or "remove", when it IS the message: the first
//      line is only that word (with "please" or "thanks") and whatever follows
//      is no longer than a signature.
// "Stop" inside a sentence ("stop by", "we had to stop hiring") is none of them.

// Edit distance with adjacent transposition, cut off above `limit`.
function editDistance(a, b, limit) {
  if (Math.abs(a.length - b.length) > limit) return limit + 1;
  let twoBack = null;
  let previous = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const current = [i];
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let value = Math.min(previous[j] + 1, current[j - 1] + 1, previous[j - 1] + cost);
      if (twoBack && i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        value = Math.min(value, twoBack[j - 2] + 1);
      }
      current.push(value);
    }
    twoBack = previous;
    previous = current;
  }
  return previous[b.length];
}

/**
 * A misspelled "unsubscribe". The word must start "un" or "us", be about as
 * long, and be within two edits. "subscribe" does not start that way, so a
 * prospect who writes "I never subscribed" is not opted out by this rule.
 */
function isUnsubscribeTypo(word) {
  const token = String(word || '').toLowerCase().replace(/-/g, '');
  if (token.length < 8 || token.length > 13 || !/^u[ns]/.test(token)) return false;
  return token !== 'unsubscribe' && editDistance(token, 'unsubscribe', 2) <= 2;
}

function hasUnsubscribeTypo(text) {
  return (String(text || '').match(/[A-Za-z]+(?:-[A-Za-z]+)*/g) || []).some(isUnsubscribeTypo);
}

// Device and mail-app signatures. iPhone Mail sends HTML alone, so "Stop" and
// "Sent from my iPhone" arrive as one flattened line. Used only to decide
// whether a message is nothing but a command; never to match a phrase.
const DEVICE_SIGNATURES = [
  /\bsent (?:from|via|using|with) (?:my |the |a |an )?[^\n]{1,80}/gi,
  /\bget outlook for [^\n]{1,80}/gi,
];
const COMMAND_PADDING = '(?:please|pls|plz|kindly|now|it|this|these|all|thanks|thank you|thx|ty|regards|best regards|kind regards|best)';
const BARE_OPT_OUT_COMMAND = new RegExp(`^(?:${COMMAND_PADDING} )*(stop|remove)(?: ${COMMAND_PADDING})*$`);
const GREETING_LINE = /^(?:hi|hello|hey|dear|good (?:morning|afternoon|evening))\b[^\n]{0,40}$/i;
const MAX_SIGNATURE_LINES = 12;
const MAX_SIGNATURE_CHARS = 800;

/** 'bare_stop' / 'bare_remove' when the message is only that command (plus a signature), else ''. */
function bareOptOutCommand(text) {
  let cleaned = String(text || '').replace(/\r/g, '');
  for (const pattern of DEVICE_SIGNATURES) cleaned = cleaned.replace(pattern, '\n');
  const lines = cleaned.split('\n').map(line => line.trim()).filter(Boolean);
  if (lines.length > 1 && GREETING_LINE.test(lines[0])) lines.shift();
  if (!lines.length) return '';
  const head = lines[0].toLowerCase().replace(/[^a-z\s]+/g, ' ').replace(/\s+/g, ' ').trim();
  const command = BARE_OPT_OUT_COMMAND.exec(head);
  if (!command) return '';
  const rest = lines.slice(1);
  if (rest.length > MAX_SIGNATURE_LINES || rest.join('\n').length > MAX_SIGNATURE_CHARS) return '';
  return command[1] === 'stop' ? 'bare_stop' : 'bare_remove';
}

const subjectWithoutPrefixes = subject => String(subject || '').replace(/^(?:\s*(?:re|fwd?|aw|tr)\s*:\s*)+/i, '').trim();

/**
 * The opt-out signal in a message, or ''. Text only: no model, no CRM state.
 * The subject counts for phrases as it always has; it counts as a bare command
 * only when the message has no body at all.
 */
function explicitOptOutSignal(text, { subject = '' } = {}) {
  const own = String(text || '');
  const body = `${subject}\n${own}`.trim();
  if (!body) return '';
  return firstMatch(UNSUBSCRIBE_MARKERS, body)
    || (hasUnsubscribeTypo(body) ? 'unsubscribe_misspelled' : '')
    || bareOptOutCommand(own)
    || (own.trim() ? '' : bareOptOutCommand(subjectWithoutPrefixes(subject)));
}

/**
 * Fail-safe phrase detectors. These do not call a model and do not consult CRM
 * state. They exist so an explicit opt-out or rejection cannot be lost just
 * because Haiku is down, rate-limited, or uncertain.
 */
function hasExplicitUnsubscribePhrase(text, { subject = '' } = {}) {
  return Boolean(explicitOptOutSignal(text, { subject }));
}

function hasExplicitNegativePhrase(text, { subject = '' } = {}) {
  const body = `${subject}\n${String(text || '')}`.trim();
  if (!body) return false;
  if (explicitOptOutSignal(text, { subject })) return false;
  if (firstMatch(BUYING_INTENT_MARKERS, body)) return false;
  return Boolean(firstMatch(REJECTION_MARKERS, body));
}

// ── DATE EXTRACTION ─────────────────────────────────────────────────────────

const MONTHS = ['january','february','march','april','may','june','july','august','september','october','november','december'];
const MONTH_RE = MONTHS.join('|');

/**
 * A return date, but only when it is unambiguous.
 *
 * "back July 21" is confident. "back next week", "back shortly", or a bare
 * "21st" is not, and returns ''. Inventing a date here would silently schedule
 * real outreach at a real business on a guess, so ambiguity always loses.
 */
const WEEKDAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
const WEEKDAY_RE = WEEKDAYS.join('|');

function yearFromNow(now) {
  const ms = Date.parse(now || '');
  return Number.isFinite(ms) ? new Date(ms).getUTCFullYear() : 0;
}

function nextWeekdayIso(base, weekdayIndex) {
  const start = new Date(Date.UTC(base.getUTCFullYear(), base.getUTCMonth(), base.getUTCDate()));
  let delta = (weekdayIndex - start.getUTCDay() + 7) % 7;
  if (delta === 0) delta = 7;
  start.setUTCDate(start.getUTCDate() + delta);
  return start.toISOString().slice(0, 10);
}

// Abbreviations real autoresponders use ("Returning Oct 21"). They are only
// ever read straight after a return phrase, so "may" elsewhere is inert.
const MONTH_ABBREVIATIONS = Object.freeze({
  jan: 0, feb: 1, mar: 2, apr: 3, jun: 5, jul: 6, aug: 7, sep: 8, sept: 8, oct: 9, nov: 10, dec: 11,
});
const MONTH_TOKEN_RE = `(?:${MONTH_RE}|${Object.keys(MONTH_ABBREVIATIONS).sort((a, b) => b.length - a.length).join('|')})\\.?`;
const monthIndexOf = token => {
  const name = lower(token).replace(/\.$/, '');
  return MONTHS.includes(name) ? MONTHS.indexOf(name) : (MONTH_ABBREVIATIONS[name] ?? -1);
};
// A return phrase; whatever follows it is read as the return date.
const RETURN_ANCHOR_RE = /\b(?:until|till|back|return(?:s|ing)?|re-?open(?:s|ing)?|resum\w*)\b(?:\s+(?:in|to)\s+(?:the\s+)?office)?(?:\s+(?:on|by))?/gi;
const RETURN_TAIL_RE = new RegExp(
  `^\\s*,?\\s*(?:(${WEEKDAY_RE})\\b\\s*,?\\s*)?(?:the\\s+)?(?:`
  + `(${MONTH_TOKEN_RE})\\s+(\\d{1,2})(?:st|nd|rd|th)?\\b(?:,?\\s+(\\d{4})\\b)?`
  + `|(\\d{1,2})(?:st|nd|rd|th)?(?:\\s+of)?\\s+(${MONTH_TOKEN_RE})(?![a-z])(?:,?\\s+(\\d{4})\\b)?`
  + '|(\\d{1,2})\\/(\\d{1,2})(?:\\/(\\d{4}|\\d{2}))?(?![\\d/])'
  + ')?', 'i');
const DAY_MS = 24 * 60 * 60 * 1000;
// A stated date this far either side of the message is a misreading or a stale
// autoresponder, not a return. Dates in one message may differ by a weekend
// ("out until Friday 16, back Monday 19"); further apart they contradict.
const RETURN_DATE_PAST_DAYS = 14;
const RETURN_DATE_HORIZON_DAYS = 60;
const RETURN_DATE_SPREAD_DAYS = 4;

/**
 * The return date stated after one return phrase: { ms } for a usable date,
 * { conflict } for a malformed date or a weekday that contradicts it, or null
 * when the phrase is not followed by a date at all ("back shortly").
 */
function statedReturnAfterAnchor(tail, { resolvedYear, messageDayMs }) {
  const match = RETURN_TAIL_RE.exec(tail);
  const weekdayIndex = match && match[1] ? WEEKDAYS.indexOf(lower(match[1])) : -1;
  let month = -1; let day = 0; let statedYear = 0;
  if (match && match[2]) { month = monthIndexOf(match[2]); day = Number(match[3]); statedYear = Number(match[4] || 0); }
  else if (match && match[6]) { month = monthIndexOf(match[6]); day = Number(match[5]); statedYear = Number(match[7] || 0); }
  else if (match && match[8]) {
    // North American month/day. A first number above 12 is a day/month
    // order this parser does not read, so it is malformed rather than guessed.
    month = Number(match[8]) - 1; day = Number(match[9]); statedYear = Number(match[10] || 0);
    if (month < 0 || month > 11) return { conflict: 'unreadable numeric date' };
  }
  if (month < 0) {
    // Digits where a date belongs ("until Monday, 10//05/26", "on the 21st")
    // are a date we cannot read — never a reason to fall back to the weekday.
    const rest = match ? tail.slice(match[0].length) : tail;
    if (/^\s*,?\s*(?:the\s+)?\d/.test(rest)) return { conflict: 'malformed date' };
    if (weekdayIndex < 0) return null;
    // "until Monday" is resolved against the message's own timestamp only.
    if (!Number.isFinite(messageDayMs)) return null;
    return { ms: Date.parse(nextWeekdayIso(new Date(messageDayMs), weekdayIndex)) };
  }
  let year = statedYear ? (statedYear < 100 ? 2000 + statedYear : statedYear) : resolvedYear;
  if (!year) return null;   // no year and no message date: refuse rather than guess
  const at = y => {
    const ms = Date.UTC(y, month, day);
    const date = new Date(ms);
    return date.getUTCMonth() === month && date.getUTCDate() === day ? ms : NaN;
  };
  let ms = at(year);
  // "back January 5" written on December 20 means next January.
  if (!statedYear && Number.isFinite(ms) && Number.isFinite(messageDayMs)
    && ms < messageDayMs - RETURN_DATE_PAST_DAYS * DAY_MS) ms = at(++year);
  if (!Number.isFinite(ms)) return { conflict: 'not a calendar date' };
  if (weekdayIndex >= 0 && new Date(ms).getUTCDay() !== weekdayIndex) {
    return { conflict: `${WEEKDAYS[weekdayIndex]} does not fall on ${new Date(ms).toISOString().slice(0, 10)}` };
  }
  return { ms };
}

/**
 * A return date, but only when it is unambiguous.
 *
 * Read only after a return phrase ("back", "until", "returning", "reopen",
 * "resume"), so a date in a signature is never a return. Accepts "October
 * 21", "Oct 21st", "21 October", "10/21", "10/21/26" and an optional weekday
 * that must agree with the date. "until Monday" resolves from the message's
 * own timestamp; "next Monday", "next week", "the 21st", a malformed or
 * self-contradicting date, or one implausibly far from the message returns ''.
 */
function extractReturnDate(text, { year, now = null } = {}) {
  const value = String(text || '');
  const baseMs = Date.parse(now || '');
  const base = Number.isFinite(baseMs) ? new Date(baseMs) : null;
  const resolvedYear = year || (base ? base.getUTCFullYear() : 0);
  const messageDayMs = base ? Date.UTC(base.getUTCFullYear(), base.getUTCMonth(), base.getUTCDate()) : NaN;
  const found = [];
  for (const anchor of value.matchAll(RETURN_ANCHOR_RE)) {
    const stated = statedReturnAfterAnchor(value.slice(anchor.index + anchor[0].length, anchor.index + anchor[0].length + 60),
      { resolvedYear, messageDayMs });
    if (!stated) continue;
    if (stated.conflict) return '';
    found.push(stated.ms);
  }
  if (!found.length) return '';
  const earliest = Math.min(...found);
  const latest = Math.max(...found);
  if (latest - earliest > RETURN_DATE_SPREAD_DAYS * DAY_MS) return '';
  if (Number.isFinite(messageDayMs) && (earliest < messageDayMs - RETURN_DATE_PAST_DAYS * DAY_MS
    || latest > messageDayMs + RETURN_DATE_HORIZON_DAYS * DAY_MS)) return '';
  return new Date(latest).toISOString().slice(0, 10);
}

/**
 * Resolve a prospect-requested recontact date from explicit timing language.
 * Relative phrases are anchored to the immutable inbound-message timestamp,
 * never to the time a worker happens to process or replay the message.
 */
function extractRecontactDate(text, { now = null, year = null } = {}) {
  const value = String(text || '');
  const baseMs = Date.parse(now || '');
  const base = Number.isFinite(baseMs) ? new Date(baseMs) : null;
  const explicit = new RegExp(
    `(?:follow up|reach out|try me|contact me|circle back|check back|revisit)(?:\\s+(?:with me|again))?\\s+` +
    `(?:after|on|in)\\s+(?:the\\s+)?(?:(${MONTH_RE})\\s+(\\d{1,2})(?:st|nd|rd|th)?(?:,?\\s+(\\d{4}))?|(\\d{1,2})(?:st|nd|rd|th)?\\s+(${MONTH_RE})(?:,?\\s+(\\d{4}))?)`,
    'i');
  const match = explicit.exec(value);
  if (match) {
    const monthName = lower(match[1] || match[5]);
    const day = Number(match[2] || match[4]);
    const statedYear = Number(match[3] || match[6] || year || 0);
    const monthIndex = MONTHS.indexOf(monthName);
    let resolvedYear = statedYear;
    if (!resolvedYear && base && monthIndex >= 0) {
      resolvedYear = base.getUTCFullYear();
      const candidate = Date.UTC(resolvedYear, monthIndex, day);
      if (candidate <= base.getTime()) resolvedYear += 1;
    }
    if (monthIndex >= 0 && resolvedYear && day >= 1 && day <= 31) {
      const date = new Date(Date.UTC(resolvedYear, monthIndex, day));
      if (date.getUTCMonth() === monthIndex && date.getUTCDate() === day) return date.toISOString().slice(0, 10);
    }
  }
  if (!base) return '';
  if (/\b(?:(?:follow up|reach out|try me|contact me|circle back|check back|revisit)(?:\s+(?:with me|again))?\s+(?:in\s+)?next month|maybe next month)\b/i.test(value)) {
    return new Date(Date.UTC(base.getUTCFullYear(), base.getUTCMonth() + 1, 1)).toISOString().slice(0, 10);
  }
  if (/\b(?:(?:follow up|reach out|try me|contact me|circle back|check back|revisit)(?:\s+(?:with me|again))?\s+(?:in\s+)?next quarter|circle back next quarter)\b/i.test(value)) {
    const nextQuarterMonth = (Math.floor(base.getUTCMonth() / 3) + 1) * 3;
    return new Date(Date.UTC(base.getUTCFullYear(), nextQuarterMonth, 1)).toISOString().slice(0, 10);
  }
  const monthOnly = new RegExp(
    `(?:follow up|reach out|try me|contact me|circle back|check back|revisit)(?:\\s+(?:with me|again))?\\s+(?:in|after)\\s+(${MONTH_RE})\\b`,
    'i').exec(value);
  if (monthOnly) {
    const monthIndex = MONTHS.indexOf(lower(monthOnly[1]));
    let resolvedYear = base.getUTCFullYear();
    if (monthIndex <= base.getUTCMonth()) resolvedYear += 1;
    return new Date(Date.UTC(resolvedYear, monthIndex, 1)).toISOString().slice(0, 10);
  }
  return '';
}

/**
 * An email address the sender is redirecting us to. Returned as EVIDENCE only —
 * this module never swaps a lead's identity, and nothing downstream may either
 * without a human approving it.
 */
function extractProposedEmail(text, { currentEmail = '' } = {}) {
  const found = String(text || '').match(/[a-z0-9][a-z0-9._%+-]*@[a-z0-9.-]+\.[a-z]{2,}/gi) || [];
  const current = lower(currentEmail);
  for (const candidate of found) {
    const value = lower(candidate);
    if (value === current) continue;
    if (/(?:no-?reply|do-?not-?reply|mailer-daemon|postmaster)/.test(value)) continue;
    if (!isUsableReplyIdentity(value)) continue;
    return value;
  }
  return '';
}

/**
 * The two signals that make a departed-contact notice, or null. Refuses when the
 * message also carries an opt-out, buying intent, a question, or a personal
 * out-of-office line: those are read by the ordinary rules, exactly as before.
 * The Outlook "Automatic reply" subject is not a refusal: departure notices are
 * often sent with it.
 */
function departedContactSignals(body, text, { subject = '' } = {}) {
  const departure = firstMatch(DEPARTED_CONTACT_MARKERS, body);
  const notice = departure ? firstMatch(DEPARTURE_NOTICE_MARKERS, body) : '';
  if (!departure || !notice) return null;
  if (explicitOptOutSignal(text, { subject }) || firstMatch(BUYING_INTENT_MARKERS, body) || /\?/.test(body)) return null;
  const personalAbsence = OUT_OF_OFFICE_MARKERS.filter(([name]) => name !== 'automatic_reply_header');
  if (firstMatch(personalAbsence, body)) return null;
  return [`departed:${departure}`, `notice:${notice}`];
}

// ── CLASSIFICATION ──────────────────────────────────────────────────────────

/**
 * Classify the TEXT of an inbound message. Text only — no stage, no company
 * name, no CRM state of any kind reaches this function.
 *
 * Order matters and encodes the policy:
 *   machine before human, opt-out before intent, intent before sentiment.
 */
function classifyReplyText(text, { subject = '', currentEmail = '', year = null, now = null } = {}) {
  const body = `${subject}\n${String(text || '')}`.trim();
  const signals = [];
  const result = (state, extra = {}) => ({
    state, signals, classifierVersion: CLASSIFIER_VERSION,
    subtype: null, reason: null, genuineHuman: GENUINE_HUMAN_STATES.includes(state),
    ...extra,
  });

  if (!body) return result(REPLY_STATE.UNKNOWN, { confidence: 'none', note: 'no message text to classify' });

  // 1. A redirect to a different mailbox. Checked before generic automation
  //    because it needs a human decision, not a "come back later".
  const migration = firstMatch(MAILBOX_MIGRATION_MARKERS, body);
  const proposedEmail = migration ? extractProposedEmail(body, { currentEmail }) : '';
  // A redirect claim needs corroboration: either a replacement address to point
  // at, or an explicit statement that this mailbox is dead. Otherwise it is
  // just a sentence, and treating it as a contact change would strand the lead.
  if (migration && (proposedEmail || ['no_longer_monitored', 'not_monitored'].includes(migration))) {
    signals.push(migration);
    return result(REPLY_STATE.CONTACT_CHANGE_REVIEW, {
      subtype: AUTOMATED_SUBTYPE.MAILBOX_MIGRATION,
      proposedEmail: proposedEmail || null,
      // Explicitly recorded so no downstream code mistakes evidence for consent.
      identityMutationAllowed: false,
      confidence: proposedEmail ? 'high' : 'medium',
    });
  }

  // 1b. The contact has left the company and the mailbox only forwards. This
  //     is neither a referral (nobody handed us a buyer) nor a generic
  //     autoresponder (the sequence must not keep writing to a person who is
  //     gone). It becomes a contact-change review: a person decides, nothing
  //     is mailed. Anything a person might still be saying falls through to the
  //     rules below unchanged: an opt-out, buying intent, a question, or an
  //     out-of-office for the contact themselves.
  const departed = departedContactSignals(body, text, { subject });
  if (departed) {
    signals.push(...departed);
    return result(REPLY_STATE.CONTACT_CHANGE_REVIEW, {
      subtype: AUTOMATED_SUBTYPE.CONTACT_DEPARTED,
      // The forwarding address belongs to someone else, so it is never offered
      // as this lead's new address. It is kept as evidence for the owner only.
      proposedEmail: null,
      suppliedContact: extractProposedEmail(body, { currentEmail }) || null,
      identityMutationAllowed: false,
      confidence: 'high',
    });
  }

  // 2. A machine answered.
  const closure = firstMatch(TEMPORARY_CLOSURE_MARKERS, body);
  const ooo = firstMatch(OUT_OF_OFFICE_MARKERS, body);
  const auto = firstMatch(AUTOMATED_MARKERS, body);
  if (closure || ooo || auto) {
    const subtype = closure ? AUTOMATED_SUBTYPE.TEMPORARY_CLOSURE
      : ooo ? AUTOMATED_SUBTYPE.OUT_OF_OFFICE
        : AUTOMATED_SUBTYPE.AUTORESPONDER;
    signals.push(closure || ooo || auto);
    const returnDate = extractReturnDate(body, { year: year || yearFromNow(now), now });
    return result(REPLY_STATE.AUTOMATED_REPLY, {
      subtype, returnDate: returnDate || null,
      confidence: returnDate ? 'high' : 'medium',
    });
  }

  // 3. An explicit opt-out is unambiguous and outranks everything human.
  const unsubscribe = explicitOptOutSignal(text, { subject });
  if (unsubscribe) {
    signals.push(unsubscribe);
    return result(REPLY_STATE.NEGATIVE, { reason: 'unsubscribe_request', confidence: 'high' });
  }

  // 4. Commercial intent — BEFORE rejection wording, which is the whole fix.
  //    A prospect may criticise the product at length and still be buying.
  const intent = firstMatch(BUYING_INTENT_MARKERS, body);
  const rejection = firstMatch(REJECTION_MARKERS, body);
  if (intent) {
    signals.push(intent);
    if (rejection) signals.push(`overridden:${rejection}`);
    return result(REPLY_STATE.POSITIVE, {
      reason: 'explicit_evaluation_intent',
      // Lower confidence when the same message also rejects: a human should
      // still see it, even though the funnel counts it as a live opportunity.
      confidence: rejection ? 'medium' : 'high',
    });
  }

  // 5. Rejection with no intent attached.
  if (rejection) {
    signals.push(rejection);
    return result(REPLY_STATE.NEGATIVE, { reason: 'explicit_rejection', confidence: 'high' });
  }

  // 5b. Existing provider / internal team. Not interest and not an opt-out.
  const alreadyHandled = firstMatch(ALREADY_HANDLED_MARKERS, body);
  if (alreadyHandled) {
    signals.push(alreadyHandled);
    return result(REPLY_STATE.NEEDS_HUMAN, {
      reason: NEEDS_HUMAN_REASON.ALREADY_HANDLED, confidence: 'high',
    });
  }

  // 6. Genuine human, but a person needs to read it.
  const wrongPerson = firstMatch(WRONG_PERSON_MARKERS, body);
  const forwarded = firstMatch(FORWARDED_MARKERS, body);
  if (forwarded || wrongPerson) {
    signals.push(forwarded || wrongPerson);
    // A human who actually hands over an address has given us something
    // concrete to act on, which is a different job from "we'll pass it along".
    // The address is EVIDENCE ONLY — nothing may mail it automatically.
    const suppliedContact = extractProposedEmail(body, { currentEmail });
    if (suppliedContact) {
      signals.push('contact_supplied');
      return result(REPLY_STATE.NEEDS_HUMAN, {
        reason: NEEDS_HUMAN_REASON.DECISION_MAKER_CONTACT_SUPPLIED,
        suppliedContact, identityMutationAllowed: false, confidence: 'high',
      });
    }
    return result(REPLY_STATE.NEEDS_HUMAN, {
      reason: NEEDS_HUMAN_REASON.FORWARDED_TO_DECISION_MAKER, confidence: 'medium',
    });
  }

  // "Not now — we'll come back to you." Checked BEFORE the question fallback so
  // a deferral that happens to contain a question mark is still read as timing.
  const revisitDate = extractRecontactDate(body, { now, year });
  const deferral = firstMatch(DEFERRAL_MARKERS, body);
  if (deferral || revisitDate) {
    signals.push(deferral || 'explicit_recontact_date');
    return result(REPLY_STATE.NEEDS_HUMAN, {
      reason: NEEDS_HUMAN_REASON.DEFERRED_TIMING,
      // A revisit date is only ever carried when the prospect actually stated
      // one. "later" and "once things settle" stay undated on purpose.
      revisitDate: revisitDate || null,
      confidence: 'high',
    });
  }
  if (/\?/.test(body)) {
    signals.push('question_mark');
    return result(REPLY_STATE.NEEDS_HUMAN, {
      reason: NEEDS_HUMAN_REASON.QUESTION_OR_OBJECTION, confidence: 'medium',
    });
  }
  return result(REPLY_STATE.NEEDS_HUMAN, {
    reason: NEEDS_HUMAN_REASON.UNCLEAR_INTENT, confidence: 'low',
  });
}

// ── EVIDENCE HIERARCHY ──────────────────────────────────────────────────────

// Legacy `[REPLY: ...]` labels, mapped to canonical states. These stay usable
// as FALLBACK evidence — they were written by a real process about a real
// message — but they never outrank a verified inbound activity.
const LEGACY_TAG_STATE = [
  [/^unsubscribed?$/i, REPLY_STATE.NEGATIVE, 'unsubscribe_request'],
  [/^not interested$/i, REPLY_STATE.NEGATIVE, 'explicit_rejection'],
  [/^(?:interested|meeting requested)$/i, REPLY_STATE.POSITIVE, 'legacy_interest_tag'],
  [/^(?:ooo|out of office)/i, REPLY_STATE.AUTOMATED_REPLY, AUTOMATED_SUBTYPE.OUT_OF_OFFICE],
  [/^wrong person/i, REPLY_STATE.NEEDS_HUMAN, NEEDS_HUMAN_REASON.ADMINISTRATIVE_RESPONSE],
  [/^question/i, REPLY_STATE.NEEDS_HUMAN, NEEDS_HUMAN_REASON.QUESTION_OR_OBJECTION],
  [/^needs human$/i, REPLY_STATE.NEEDS_HUMAN, NEEDS_HUMAN_REASON.UNCLEAR_INTENT],
];

function legacyTagsFrom(notes) {
  return [...String(notes || '').matchAll(/\[REPLY:\s*([^\]]+)\]/gi)]
    .map(match => String(match[1] || '').split(/[—|]/)[0].trim())
    .filter(Boolean);
}

function stateFromLegacyTag(label) {
  for (const [pattern, state, reason] of LEGACY_TAG_STATE) {
    if (pattern.test(String(label || '').trim())) return { state, reason };
  }
  return null;
}

const INBOUND_REPLY_EVENT = 'inbound_reply';
// Event types that constitute verified inbound evidence. The canonical event is
// preferred; the older per-category names remain valid evidence of a real
// message and are read, never rewritten.
const LEGACY_REPLY_EVENT_TYPES = Object.freeze([
  'inbound_reply', 'positive_reply', 'meeting_requested', 'late_reply', 'question_reply',
  'negative_reply', 'unsubscribe_reply', 'wrong_person_reply', 'needs_human_reply',
  'out_of_office_reply',
]);

const parseMetadata = value => {
  try { return JSON.parse(value || '{}') || {}; } catch (_) { return {}; }
};

/**
 * The single question the rest of the CRM should ask: what do we actually know
 * about this lead's reply state, and on what basis?
 *
 * Precedence, strongest first:
 *   1. an explicit human override
 *   2. a stored inbound-reply activity (verified provider evidence)
 *   3. a legacy [REPLY: ...] tag
 *   4. nothing → UNKNOWN
 *
 * A CRM stage is NOT on that list at any position. That omission is the point
 * of this module: `emailStatus: replied` and `stage: Unsubscribed` describe
 * spreadsheet cells, not messages, and two production leads are mislabelled
 * Negative today purely because the old code treated them as proof.
 */
function resolveReplyState(lead = {}, { activities = [], manualOverride = null } = {}) {
  const base = {
    state: REPLY_STATE.UNKNOWN, source: EVIDENCE_SOURCE.NONE, subtype: null, reason: null,
    genuineHuman: false, classifierVersion: CLASSIFIER_VERSION,
    identityIssue: malformedEmailReason(lead.email) || null,
  };

  // 1. A human said so.
  if (manualOverride && manualOverride.state) {
    return {
      ...base, state: manualOverride.state, source: EVIDENCE_SOURCE.MANUAL_OVERRIDE,
      subtype: manualOverride.subtype || null, reason: manualOverride.reason || null,
      genuineHuman: GENUINE_HUMAN_STATES.includes(manualOverride.state),
      overriddenBy: manualOverride.by || null, overriddenAt: manualOverride.at || null,
      overrideId: manualOverride.overrideId || null,
    };
  }

  // 2. Verified inbound activity. A malformed identity cannot carry evidence,
  //    so it is rejected before any activity is trusted.
  if (!base.identityIssue) {
    const inbound = activities
      .filter(row => LEGACY_REPLY_EVENT_TYPES.includes(String(row.eventType || '')))
      .sort((a, b) => String(b.occurredAt || '').localeCompare(String(a.occurredAt || '')));
    // The most recent GENUINE human message wins, so a later real reply is not
    // masked by an autoresponder that arrived first.
    const genuine = inbound.find(row => {
      const meta = parseMetadata(row.metadata);
      const state = meta.canonicalState || '';
      return state ? GENUINE_HUMAN_STATES.includes(state) : String(row.eventType) !== 'out_of_office_reply';
    });
    const chosen = genuine || inbound[0];
    if (chosen) {
      const meta = parseMetadata(chosen.metadata);
      const state = meta.canonicalState
        || (String(chosen.eventType) === 'out_of_office_reply' ? REPLY_STATE.AUTOMATED_REPLY : null);
      if (state) {
        return {
          ...base, state, source: EVIDENCE_SOURCE.CANONICAL_ACTIVITY,
          subtype: meta.subtype || null, reason: meta.reason || null,
          genuineHuman: GENUINE_HUMAN_STATES.includes(state),
          providerMessageId: meta.gmailMessageId || null,
          providerThreadId: meta.gmailThreadId || null,
          occurredAt: chosen.occurredAt || null,
          // Operational evidence, passed through rather than dropped. The
          // writer already stores these; without surfacing them the operations
          // layer cannot tell a dated closure from an undated one, or a
          // meeting request from general interest.
          returnDate: meta.returnDate || null,
          revisitDate: meta.revisitDate || null,
          proposedEmail: meta.proposedEmail || null,
          suppliedContact: meta.suppliedContact || null,
          evidenceSignals: Array.isArray(meta.evidenceSignals) ? meta.evidenceSignals : [],
          confidence: meta.confidence || null,
          // Present only on rows read through reply-decision's operational
          // view: production's decision for this message, and whether the
          // state above is that decision's or the rule classifier's.
          replyDecision: meta.replyDecision || null,
          canonicalStateSource: meta.canonicalStateSource || null,
          ruleCanonicalState: meta.ruleCanonicalState || null,
        };
      }
    }
  }

  // 3. Legacy tags — real evidence, weaker provenance.
  if (!base.identityIssue) {
    for (const label of legacyTagsFrom(lead.notes)) {
      const mapped = stateFromLegacyTag(label);
      if (!mapped) continue;
      return {
        ...base, state: mapped.state, source: EVIDENCE_SOURCE.LEGACY_TAG,
        reason: mapped.reason, legacyTag: label,
        genuineHuman: GENUINE_HUMAN_STATES.includes(mapped.state),
      };
    }
  }

  // 4. Nothing. Say so, rather than inventing a sentiment from a stage.
  return {
    ...base,
    note: base.identityIssue
      ? 'lead identity is malformed, so no reply evidence can be trusted'
      : 'no reply evidence: no inbound activity and no reply tag',
  };
}

/** Did a real person send us a message? The denominator for genuine analytics. */
const isGenuineHumanReply = resolved => Boolean(resolved && resolved.genuineHuman);

/** Did any inbound message arrive, human or machine? Operational statistic only. */
const isInboundMessage = resolved =>
  Boolean(resolved) && resolved.state !== REPLY_STATE.UNKNOWN;

module.exports = {
  REPLY_STATE, AUTOMATED_SUBTYPE, NEEDS_HUMAN_REASON, EVIDENCE_SOURCE, DEFERRAL_MARKERS,
  CLASSIFIER_VERSION, GENUINE_HUMAN_STATES, INBOUND_REPLY_EVENT, LEGACY_REPLY_EVENT_TYPES,
  CANONICAL_REPLY_BOUNDARY, resolveCanonicalReplyBoundary, isAfterBoundary,
  classifyReplyText, resolveReplyState, isGenuineHumanReply, isInboundMessage,
  extractReturnDate, extractRecontactDate, extractProposedEmail, malformedEmailReason, isUsableReplyIdentity,
  legacyTagsFrom, stateFromLegacyTag,
  hasExplicitUnsubscribePhrase, hasExplicitNegativePhrase, UNSUBSCRIBE_MARKERS, REJECTION_MARKERS,
  explicitOptOutSignal, bareOptOutCommand, isUnsubscribeTypo,
  ALREADY_HANDLED_MARKERS, WRONG_PERSON_MARKERS, DEPARTED_CONTACT_MARKERS, DEPARTURE_NOTICE_MARKERS,
};
