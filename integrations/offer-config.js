'use strict';

const { BOOKING_URL } = require('../booking');
const { OFFER_STATEMENT, SETUP_FEE_SENTENCE, offerWordingProblem } = require('../guarantee');
const { CAMPAIGN_FAMILY, resolveLeadFamily } = require('./campaign-versions');
const {
  staffingQualifyQuestionReply, staffingSendInfoReply, staffingQualifiedReply,
} = require('./staffing-reply-policy');
const { isTrackedStaffingLandingUrl } = require('./staffing-campaign');

const OFFERS = Object.freeze({
  dental_ai_receptionist: Object.freeze({
    id: 'dental_pay_per_booking_v1',
    name: '24/7 answering and booking software',
    targetCustomer: 'dental practices',
    description: 'It answers missed calls in a natural voice, collects caller details, and books or requests an appointment using the clinic\'s services, hours, and booking preferences.',
    outcome: 'Help turn otherwise missed calls into booked patients.',
    fulfillment: 'A working demo is configured with the clinic\'s real services without touching its live phone line.',
    bookingUrl: BOOKING_URL,
    approvedClaims: Object.freeze([
      'The software can answer calls 24/7.',
      'It confirms unclear details instead of guessing.',
      'It can send SMS and email booking confirmations.',
      'It does not diagnose or give clinical advice.',
      'The active offer charges only for appointments booked through the system.',
    ]),
    prohibitedClaims: Object.freeze(['guaranteed results', 'specific patient volume', 'named clients', 'unconfigured prices', 'legal or privacy guarantees']),
    faq: Object.freeze({
      what: 'It is 24/7 answering and booking software for dental practices that handles missed calls and helps turn them into booked patients.',
      how: 'It is configured with the clinic\'s services, hours, and booking preferences, then answers callers, confirms their details, and books or requests an appointment.',
      next: 'The first step is a short call to confirm fit and show a working clinic-specific demo. It does not touch the live phone line.',
      who: 'It is built for dental practices that want coverage for calls that would otherwise ring out.',
    }),
    pricing: null,
  }),
  industrial_staffing: Object.freeze({
    id: 'industrial_staffing_employer_acquisition_v1',
    name: 'employer acquisition for industrial staffing agencies',
    landingPageUrl: 'https://scalelabai.ca/staffing/',
    targetCustomer: 'industrial staffing agencies',
    companyFallback: 'your agency',
    description: 'A 30-day employer acquisition pilot built around the roles the agency already places.',
    outcome: 'Put interested employers directly on the agency’s calendar.',
    fulfillment: 'We handle the prospecting, outreach and qualification; interested employers are booked straight onto their calendar.',
    bookingUrl: BOOKING_URL,
    approvedClaims: Object.freeze([
      'This is employer acquisition, not candidate sourcing.',
      'The pilot is built around the roles the agency already places.',
      'We handle the prospecting, outreach and qualification.',
      'Interested employers are placed directly on the agency’s calendar.',
      // The offer, word for word (owner 2026-11-30). Never paraphrased.
      OFFER_STATEMENT,
      SETUP_FEE_SENTENCE,
    ]),
    prohibitedClaims: Object.freeze(['candidate sourcing', 'candidate placement', 'receptionist or call answering',
      'dental or clinic services', 'guaranteed results', 'specific employer volume', 'named clients', 'unconfigured prices']),
    faq: Object.freeze({
      what: 'It is an employer acquisition service for industrial staffing agencies — we generate qualified employer meetings, not candidates.',
      how: 'We run a 30-day pilot around the roles the agency already places, handling prospecting, outreach and qualification, then book interested employers onto their calendar.',
      next: 'The first step is a short call to confirm fit and walk through how the pilot would run for their market.',
      who: 'It is built for industrial, warehouse, manufacturing and construction/trades staffing agencies that want more employer accounts.',
    }),
    pricing: null,
  }),
  roofing_survey: Object.freeze({
    id: 'roofing_survey_v1', name: 'roofing research survey', targetCustomer: 'roofing companies',
    description: 'A short research survey. It is not a sales offer.', outcome: 'Collect operator feedback.',
    fulfillment: 'The approved survey link is sent only after a clear opt-in.', bookingUrl: '',
    approvedClaims: Object.freeze(['This is a research survey.']),
    prohibitedClaims: Object.freeze(['pricing', 'guarantees', 'sales results']), faq: Object.freeze({}), pricing: null,
  }),
});

function parsePricing(raw = process.env.OFFER_PRICING_JSON || '', env = process.env) {
  if (!String(raw).trim()) {
    const staffingWording = String(env.STAFFING_PRICING_APPROVED_WORDING || '').trim();
    return staffingWording ? { industrial_staffing: { approvedWording: staffingWording } } : {};
  }
  let parsed;
  try { parsed = JSON.parse(raw); } catch (_) { throw new Error('OFFER_PRICING_JSON must be valid JSON'); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('OFFER_PRICING_JSON must be an object');
  const staffingWording = String(env.STAFFING_PRICING_APPROVED_WORDING || '').trim();
  if (staffingWording && !(parsed.industrial_staffing && parsed.industrial_staffing.approvedWording)) {
    parsed = { ...parsed, industrial_staffing: { approvedWording: staffingWording } };
  }
  return parsed;
}

function bookingUrlForFamily(family, env = process.env) {
  const fallback = BOOKING_URL;
  if (family === CAMPAIGN_FAMILY.STAFFING) {
    return String(env.STAFFING_BOOKING_URL || env.BOOKING_URL || fallback).trim() || fallback;
  }
  if (family === CAMPAIGN_FAMILY.DENTAL || family === 'dental_ai_receptionist') {
    return String(env.DENTAL_BOOKING_URL || env.BOOKING_URL || fallback).trim() || fallback;
  }
  return String(env.BOOKING_URL || fallback).trim() || fallback;
}

function staffingPricingProblem(wording) {
  const text = String(wording || '');
  if (!text.includes(OFFER_STATEMENT)) return 'offer_statement_missing';
  return offerWordingProblem(text);
}

function offerForLead(lead, env = process.env) {
  const resolved = resolveLeadFamily(lead);
  const family = resolved.family;
  if (family === CAMPAIGN_FAMILY.UNROUTED || !resolved.confident) {
    throw new Error(resolved.reason || 'No approved offer facts for an unrouted lead');
  }
  const base = OFFERS[family];
  if (!base) throw new Error(`No approved offer facts for ${family}`);
  let pricing = parsePricing(env.OFFER_PRICING_JSON, env)[family] || null;
  if (pricing && (!pricing.approvedWording || typeof pricing.approvedWording !== 'string')) {
    throw new Error(`Pricing for ${family} requires approvedWording`);
  }
  // Staffing has one offer wording. Configured pricing wording that does not
  // carry it verbatim, or that names an amount, is treated as not configured,
  // so a pricing question goes to a person instead of sending another offer.
  if (pricing && family === CAMPAIGN_FAMILY.STAFFING && staffingPricingProblem(pricing.approvedWording)) pricing = null;
  return Object.freeze({ ...base, pricing, bookingUrl: bookingUrlForFamily(family, env) });
}

// landingPageUrl is a tracked staffing landing link, passed only for automated
// delivery of the two staffing replies that carry the landing page. Omitted,
// every response is exactly what it was.
function warmResponse({ action, lead, offer, answer = '', landingPageUrl = '' }) {
  // Fallback wording is offer-scoped: a blank company must not describe a
  // staffing agency as a clinic. Dental keeps its existing wording exactly.
  const company = String(lead.company || '').trim() || offer.companyFallback || 'your clinic';
  const booking = offer.bookingUrl
    ? `Grab a quick 15 min here and I’ll show you how it would work for ${company}:\n${offer.bookingUrl}` : '';
  if (landingPageUrl && !['AUTO_STAFFING_SEND_INFO', 'AUTO_STAFFING_QUALIFIED'].includes(action)) {
    throw new Error(`${action} does not carry the staffing landing page`);
  }
  if (action === 'AUTO_BOOKING_RESPONSE') return `Absolutely — happy to show you.\n\n${booking}`;
  if (action === 'AUTO_MEETING_RESPONSE') return `Yes — the easiest way to pick a time that works is here:\n${offer.bookingUrl}`;
  if (action === 'AUTO_STAFFING_QUALIFY_QUESTION') return staffingQualifyQuestionReply();
  if (action === 'AUTO_STAFFING_SEND_INFO') return staffingSendInfoReply({ landingPageUrl });
  if (action === 'AUTO_STAFFING_QUALIFIED') {
    if (landingPageUrl && !isTrackedStaffingLandingUrl(landingPageUrl)) throw new Error('staffing landing-page URL is not a tracked landing link');
    return staffingQualifiedReply({
      company, bookingUrl: offer.bookingUrl, landingPageUrl: landingPageUrl || offer.landingPageUrl,
    });
  }
  if (action === 'AUTO_PRICING_RESPONSE') {
    if (!offer.pricing?.approvedWording) throw new Error('approved pricing is not configured');
    return `${offer.pricing.approvedWording.trim()}\n\n${booking}`;
  }
  if (action === 'AUTO_QUESTION_RESPONSE') {
    if (!String(answer).trim()) throw new Error('a grounded answer is required');
    return `${String(answer).trim()}\n\n${booking}`;
  }
  throw new Error(`Unsupported warm response action ${action}`);
}

module.exports = { OFFERS, parsePricing, offerForLead, warmResponse, bookingUrlForFamily, staffingPricingProblem };
