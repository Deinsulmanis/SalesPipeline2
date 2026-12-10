'use strict';
// Pluggable reply drafter for the ScaleLab reply screen. The wording rules live
// in docs/skills/scalelab-reply-drafting/RULES.md and are read at call time, so
// they change without a code change. The draft is a suggestion only: the owner
// edits it and nothing is sent without the button. Uses the existing Claude
// setup and its budgets (wrapCreateMessage).
//
// Booking flow (2026-11-30): every draft ends with two specific meeting times
// and the booking link (meeting-times.js; the link alone when the calendar
// cannot be read). Pricing questions get a fixed answer, never model text: the
// owner's offer wording verbatim, the setup fee named only as the approved
// phrase, no amounts (guarantee.js).
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { STAFFING_PRODUCT_FACTS } = require('../product-facts');
const { PRICING_ANSWER, offerWordingProblem } = require('../guarantee');
const { bookingUrlForFamily } = require('./offer-config');
const { CAMPAIGN_FAMILY } = require('./campaign-versions');
const { ALERT_INTENTS } = require('./scalelab-fast-reply');
const { linkOnlySentence } = require('./meeting-times');

const RULES_PATH = join(__dirname, '..', 'docs', 'skills', 'scalelab-reply-drafting', 'RULES.md');
// One booking link for every staffing reply (STAFFING_BOOKING_URL / BOOKING_URL,
// else booking.js), so rotating the link changes the drafts too.
const bookingLink = (env = process.env) => bookingUrlForFamily(CAMPAIGN_FAMILY.STAFFING, env);
const BOOKING_LINK = bookingLink();
const MODEL = 'claude-haiku-4-5-20251001';
const DRAFTABLE = new Set(ALERT_INTENTS);
const SAMPLE_LIST_INTENT = 'sample_list_request';
// The sample list itself is drafted in the Gmail thread (scalelab-sample-list-flow).
// The reply screen only points there; the placeholder blocks Send.
const SAMPLE_LIST_NOTE = '[FILL: The sample employer list is drafted in Gmail in this thread. Review and send it from Gmail, then dismiss this item.]';

const loadRules = () => readFileSync(RULES_PATH, 'utf8');
const noDashes = text => String(text).replace(/[‒-―−]/g, '-');

/**
 * Post-checks every engine's output: greeting, no stray links, then the two
 * times and the booking link (or the link alone), then the sign-off.
 */
function finishDraft(text, { firstName, times = null, link = BOOKING_LINK } = {}) {
  let out = noDashes(String(text || '').trim()).replace(/\r/g, '');
  if (!out) return null;
  const greeting = `Hi ${String(firstName || '').trim() || 'there'},`;
  if (!/^hi\b/i.test(out)) out = `${greeting}\n\n${out}`;
  out = out.replace(/\n+\s*Deins\s*$/i, '');
  // The booking call to action is appended below; drop any line the engine wrote
  // around a calendar link, and turn any other link into a placeholder.
  out = out.split('\n').filter(line => !line.includes(link) && !/calendar\.app\.google|calendar\.google\.com/i.test(line)).join('\n');
  out = out.replace(/https?:\/\/\S+/g, '[FILL: link]').replace(/\n{3,}/g, '\n\n').trim();
  const cta = times?.sentence || linkOnlySentence(link);
  return `${out}\n\n${noDashes(cta)}\n\nDeins`;
}

/**
 * Insurance Campaign 1 replies: a placeholder draft only. No model call and none
 * of the staffing product facts or wording; the owner writes the answer. The
 * [FILL: ...] marker blocks Send until it is replaced.
 */
function insuranceTemplateEngine({ firstName }) {
  const hi = `Hi ${String(firstName || '').trim() || 'there'},`;
  return { text: `${hi}\n\nThanks for getting back to me. [FILL: Insurance Campaign 1 reply]`, source: 'insurance_template_v0' };
}

/** Deterministic engine: no model call. Pricing is always answered here. */
function templateEngine({ intent, firstName }) {
  const hi = `Hi ${String(firstName || '').trim() || 'there'},`;
  const bodies = {
    interest: "Thanks for getting back to me. Happy to walk you through how we'd approach your market on a short call.",
    information_request: 'Thanks for asking. We handle the prospecting, outreach and qualification, and interested employers are booked straight onto your calendar. [FILL: anything specific they asked]',
    pricing_request: `Thanks for asking. ${PRICING_ANSWER}`,
    meeting_request: 'Glad to set up a time.',
    reschedule_request: 'No problem at all, happy to find a new time.',
  };
  return { text: `${hi}\n\n${bodies[intent]}\n\nDeins`, source: 'template_v1' };
}

/**
 * Claude engine. createMessage: an Anthropic messages.create, already wrapped
 * with the budget tracker by the caller (wrapCreateMessage, feature
 * reply_question_answer). Any failure falls back to the template engine.
 */
function claudeEngine({ createMessage, model = MODEL }) {
  return async ({ intent, inboundText, firstName, company }) => {
    const result = await createMessage({
      model, max_tokens: 400, temperature: 0,
      system: `${loadRules()}\n\n# Product facts (the only facts you may use)\n${STAFFING_PRODUCT_FACTS}`,
      messages: [{ role: 'user', content: JSON.stringify({ intent, first_name: firstName || '', company: company || '',
        prospect_message: String(inboundText || '').slice(0, 2000) }) }],
    });
    const text = (result?.content || []).filter(block => block?.type === 'text').map(block => block.text).join('\n').trim();
    if (!text || result?.stop_reason === 'max_tokens') throw new Error('draft_incomplete');
    return { text, source: `claude_v0:${model}` };
  };
}

/**
 * The drafter the queue calls. Mixed, negative, unsubscribe and unclear
 * replies never get a draft (only the alert intents do).
 * input: { intent, inboundText, firstName, company, offer?, times? }
 */
function createReplyDrafter({ engine = templateEngine, fallback = templateEngine, log = () => {}, env = process.env } = {}) {
  return async input => {
    if (!DRAFTABLE.has(input.intent)) return null;
    const finish = { firstName: input.firstName, times: input.times || null, link: bookingLink(env) };
    // An insurance reply never reaches the staffing engines.
    if (input.offer === 'insurance') {
      const text = finishDraft(insuranceTemplateEngine(input).text, finish);
      return text ? { text, source: 'insurance_template_v0' } : null;
    }
    if (input.intent === SAMPLE_LIST_INTENT) return { text: SAMPLE_LIST_NOTE, source: 'sample_list_note' };
    // The offer is a commercial promise: a pricing answer is never model text.
    const chosen = input.intent === 'pricing_request' ? templateEngine : engine;
    let draft;
    try { draft = await chosen(input); } catch (error) {
      log(`drafter engine failed (${error.message}); using template`);
      draft = await fallback(input);
    }
    let text = finishDraft(draft?.text, finish);
    let source = draft?.source;
    const problem = text && offerWordingProblem(text);
    if (problem) {
      // A paraphrased offer or an amount: the deterministic answer instead.
      log(`draft refused (${problem}); using template`);
      const safe = templateEngine(input);
      text = finishDraft(safe.text, finish);
      source = safe.source;
    }
    return text ? { text, source } : null;
  };
}

module.exports = { RULES_PATH, BOOKING_LINK, SAMPLE_LIST_NOTE, bookingLink, loadRules, finishDraft, templateEngine,
  insuranceTemplateEngine, claudeEngine, createReplyDrafter };
