'use strict';
/**
 * guarantee.js — the ScaleLab offer and guarantee, as FIXED literals.
 * ─────────────────────────────────────────────────────────────────────────────
 * This is a commercial promise. An LLM must never generate, paraphrase, soften
 * or re-state it: every reply draft, the reply policy, the offer config, the
 * product facts and the drafting rules use OFFER_STATEMENT word for word
 * (owner decision 2026-11-30). Same lock as pricing: the model has no path to
 * producing this text, because the text is assembled here and only checked
 * afterwards (offerWordingProblem).
 *
 * Why this is NOT in booking.js: booking.js is the warm-only booking asset and
 * the cold templates are guarded against importing it. The guarantee needs its
 * own home or that guard would have to be weakened.
 *
 * NO AMOUNTS here or anywhere. The setup fee is named only as SETUP_FEE_PHRASE;
 * every number is delivered on the call by a human.
 *
 * Not covered: the owner-approved cold copy of Industrial Campaign 3 / Campaign 4
 * (staffing-v4-copy.js) is pinned per lead and changes only by owner decision.
 */

// The one offer wording (owner, 2026-11-30).
const OFFER_STATEMENT = 'We start with a 30-day pilot: we test targeting and messaging for your market to find '
  + 'what books meetings with your ideal employers. You only pay for qualified meetings that actually take place. '
  + "No-shows are free, and there's no retainer or minimum.";

// The only way the setup fee is ever mentioned. No amount, ever.
const SETUP_FEE_PHRASE = 'a one-time setup fee, covered on the call';
const SETUP_FEE_SENTENCE = `There is also ${SETUP_FEE_PHRASE}.`;

// What a pricing question gets, in writing: the offer, the setup-fee line, no numbers.
const PRICING_ANSWER = `${OFFER_STATEMENT} ${SETUP_FEE_SENTENCE}`;

// The guarantee is the offer statement itself: one wording everywhere. Kept
// behind guaranteeFor() so the pre-send integrity gate keeps its shape.
const GUARANTEE_TEMPLATE = OFFER_STATEMENT;

/** Merge the company in. Throws rather than emitting a half-merged promise. */
function guaranteeFor(company) {
  const co = String(company || '').trim();
  if (!co) throw new Error('guaranteeFor: company is required — refusing to build a guarantee with an unresolved merge field');
  return GUARANTEE_TEMPLATE;
}

/**
 * Is the exact guarantee present, verbatim, for this company?
 * Used as a pre-send gate: a body that fails this must be drafted, not sent.
 * Substring rather than equality because the guarantee sits inside a longer body.
 */
function hasIntactGuarantee(body, company) {
  if (!body) return false;
  let expected;
  try { expected = guaranteeFor(company); } catch (_e) { return false; }
  return String(body).includes(expected);
}

// A money amount in any common form.
const AMOUNT = /(?:US)?\$\s*\d|\b\d[\d,.]*\s*(?:usd|dollars?|bucks)\b|\b(?:usd|cad)\s*\d/i;
// Offer terms that may appear ONLY inside the approved wording.
const OFFER_TERMS = /\b(?:retainers?|no[- ]?shows?|minimum (?:commitment|spend|term|fee)s?|no minimums?|(?:only )?pay (?:only )?for|only pay|meeting fees?|set[- ]?up (?:fee|cost|charge)s?|one[- ]time fee|performance[- ]based|performance basis|guarantee[sd]?|money[- ]back|refund)\b/i;
const normalizeSpace = text => String(text || '').replace(/[‘’]/g, "'").replace(/\s+/g, ' ');

/**
 * Why this text breaks the offer wording rule, or null when it is fine.
 * - no money amounts anywhere;
 * - offer terms (pay-for, no-shows, retainer, minimum, setup fee, guarantee,
 *   performance-based) only inside OFFER_STATEMENT or SETUP_FEE_PHRASE, verbatim.
 */
function offerWordingProblem(text) {
  const flat = normalizeSpace(text);
  if (AMOUNT.test(flat)) return 'offer_amount';
  const rest = flat.split(OFFER_STATEMENT).join(' ').split(SETUP_FEE_PHRASE).join(' ');
  if (OFFER_TERMS.test(rest)) return 'offer_paraphrased';
  return null;
}

module.exports = {
  OFFER_STATEMENT, SETUP_FEE_PHRASE, SETUP_FEE_SENTENCE, PRICING_ANSWER,
  GUARANTEE_TEMPLATE, guaranteeFor, hasIntactGuarantee, offerWordingProblem,
};
