'use strict';
// Insurance Campaign 1 sample list: the owner's wording, the offer the copy
// makes, and the build from a lead to a finished one-page PDF.
//  - Offer: Emails 2 and 3 of the renewal and hiring copy offer a short
//    sample. A clear yes to that offer is a sample_list_request (the staffing
//    detector decides the yes; insuranceSampleOffer only marks our offer).
//  - Build: renewal_list_tx / renewal_list_or read the state workers' comp
//    data, hiring_growth reads GetLeads; 8 to 15 employers or nothing.
// Nothing here sends, drafts or writes; the flow module does that.
const {
  buildRenewalSample, buildHiringSample, longDate, businessDate, MIN_ROWS,
} = require('./insurance-sample-sources');
const { renderSamplePdf } = require('./insurance-sample-pdf');
const { readInsuranceProfile } = require('./insurance-campaign-1-profile');
const { mergeValue } = require('./insurance-campaign-1-copy');

const CAMPAIGN_KEY = 'insurance_campaign_1';
const SIGNATURE = 'Deins Ulmanis | ScaleLab AI | deins@scalelabai.ca';
const SIGN_OFF = 'Deins';
const RENEWAL_HOOKS = Object.freeze(['renewal_list_tx', 'renewal_list_or']);
const HOOKS = Object.freeze([...RENEWAL_HOOKS, 'hiring_growth']);

// Our own offer in Emails 2 and 3 lives with the staffing offer (scalelab-sample-list.js).
const { INSURANCE_SAMPLE_OFFER } = require('./scalelab-sample-list');

function insuranceSampleConfig(env = process.env) {
  return { enabled: env.INSURANCE_SAMPLE_LIST_ENABLED === 'true' };
}

const isRenewalHook = hook => RENEWAL_HOOKS.includes(hook);
const noDashes = value => String(value || '').replace(/\s*[-‐-―−]\s*/g, ' ').replace(/\s+/g, ' ').trim();

/** "San Antonio, TX" -> "San Antonio"; "Salem area, OR" -> "Salem area"; "Arizona" -> "Arizona". */
const areaWord = area => noDashes(String(area || '').replace(/,\s*[A-Z]{2}$/, ''));

function sampleTitle(hook, area) {
  return `${area} employers ${isRenewalHook(hook) ? 'renewing soon' : 'hiring and growing'}`;
}

function sampleFooter(hook, sample) {
  if (isRenewalHook(hook)) {
    return `Source: ${sample.source.label} public workers' comp coverage data, pulled ${longDate(sample.pulledOn)}. `
      + 'Not endorsed or supplied by the state. Confirm policy dates with the employer.';
  }
  return `Postings checked live on ${longDate(sample.checkedOn)}.`;
}

const RENEWAL_COLUMNS = Object.freeze([
  { label: 'Employer', key: 'employer', width: 0.25 }, { label: 'City', key: 'city', width: 0.12 },
  { label: 'Industry / class', key: 'industry', width: 0.22 }, { label: 'Policy expiring', key: 'expiring', width: 0.11 },
  { label: 'Why it fits', key: 'why', width: 0.30 },
]);
const HIRING_COLUMNS = Object.freeze([
  { label: 'Employer', key: 'employer', width: 0.26 }, { label: 'City', key: 'city', width: 0.13 },
  { label: 'Open roles', key: 'roles', width: 0.30 }, { label: '12-month growth', key: 'growth', width: 0.11 },
  { label: 'Posting', key: 'link', width: 0.20, link: true },
]);

/** The lead's own values, cleaned the way the campaign's emails print them. */
function leadInputs(lead = {}) {
  const read = readInsuranceProfile(lead);
  if (!read.ok) return { ok: false, reason: 'the lead profile is unreadable' };
  const profile = read.profile;
  const value = (name, raw) => { const merged = mergeValue(name, String(raw || '')); return merged.problem ? '' : merged.value; };
  const firstRaw = String(profile.var_first_name || '').trim();
  return {
    ok: true,
    hook: String(profile.final_hook || '').trim(),
    agency: value('agency', profile.var_company) || String(profile.var_company || '').replace(/\s+/g, ' ').trim(),
    firstName: value('first_name', firstRaw),
    city: String(profile.city || '').replace(/\s+/g, ' ').trim(),
    state: String(profile.hq_state || '').trim().toUpperCase(),
  };
}

/** "Here you go, Pat: 12 San Antonio employers renewing in the next few months. ..." (before sign-off and footer). */
function draftBody({ firstName, count, area, hook }) {
  const greeting = firstName ? `Here you go, ${firstName}:` : 'Here you go:';
  const what = isRenewalHook(hook) ? 'renewing in the next few months' : 'hiring right now';
  return `${greeting} ${count} ${areaWord(area)} employers ${what}. Which of these look like the kind of accounts you want more of?`
    + `\n\n${SIGN_OFF}`;
}

const smsAgency = agency => String(agency || 'a prospect').replace(/\S+@\S+/g, '').replace(/https?:\/\/\S+/g, '')
  .replace(/\s+/g, ' ').trim().slice(0, 60) || 'a prospect';
const readySms = agency => `Sample list ready for ${smsAgency(agency)}. Draft in Gmail.`;
const failedSms = (agency, reason) => `Sample request from ${smsAgency(agency)}: couldn't build the list, ${String(reason || 'unknown reason').slice(0, 90)}`;

function failureReason(error) {
  const code = String(error?.code || '');
  if (code.startsWith('state_data')) return 'the state data did not answer';
  if (code.startsWith('getleads')) return 'GetLeads did not answer';
  return 'the list could not be built';
}

function fileName(hook, area) {
  const slug = String(area || 'sample').normalize('NFKD').replace(/[^A-Za-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return `ScaleLab-AI-sample-${slug}-${isRenewalHook(hook) ? 'renewals' : 'hiring'}.pdf`;
}

/**
 * lead -> { status: 'ready', ... , pdf } or { status: 'failed', reason }.
 * deps: { socrata (createSocrataClient), jobs (GetLeads client), log }.
 */
async function buildInsuranceSample({ lead, now = new Date(), deps = {} }) {
  const inputs = leadInputs(lead);
  if (!inputs.ok) return { status: 'failed', reason: inputs.reason };
  const { hook } = inputs;
  if (!HOOKS.includes(hook)) {
    return { status: 'failed', reason: hook ? `no sample data for ${hook.replace(/_/g, ' ')} leads yet` : 'the lead has no hook', hook, inputs };
  }
  let sample;
  try {
    sample = isRenewalHook(hook)
      ? await buildRenewalSample({ hook, city: inputs.city, now, client: deps.socrata })
      : await buildHiringSample({ city: inputs.city, state: inputs.state, now, jobs: deps.jobs, log: deps.log });
  } catch (error) {
    deps.log?.(`sample build failed: ${error.code || ''} ${error.message}`);
    return { status: 'failed', reason: failureReason(error), hook, inputs, errorCode: error.code || null };
  }
  const pulledOn = businessDate(now);
  const summary = {
    hook, area: sample.area, scope: sample.scope, rowCount: sample.rows.length,
    freshness: sample.freshness, pulledOn, sourceLabel: isRenewalHook(hook) ? sample.source.label : 'GetLeads job postings',
    creditsUsed: sample.creditsUsed || 0,
  };
  if (sample.status !== 'ready' || sample.rows.length < MIN_ROWS) {
    return { status: 'failed', reason: sample.reason || 'too few employers', inputs, ...summary };
  }
  const title = sampleTitle(hook, sample.area);
  const { bytes, fontSize } = await renderSamplePdf({
    title, preparedFor: `Prepared for ${inputs.agency}`, dateLabel: longDate(pulledOn),
    columns: isRenewalHook(hook) ? RENEWAL_COLUMNS : HIRING_COLUMNS, rows: sample.rows,
    footer: sampleFooter(hook, { ...sample, pulledOn }), signature: SIGNATURE, createdAt: new Date(now),
  });
  return {
    status: 'ready', inputs, ...summary, title, fontSize,
    rows: sample.rows, filename: fileName(hook, sample.area), pdf: Buffer.from(bytes),
    body: draftBody({ firstName: inputs.firstName, count: sample.rows.length, area: sample.area, hook }),
  };
}

module.exports = {
  CAMPAIGN_KEY, SIGNATURE, HOOKS, RENEWAL_HOOKS, INSURANCE_SAMPLE_OFFER, RENEWAL_COLUMNS, HIRING_COLUMNS,
  insuranceSampleConfig, isRenewalHook, areaWord, sampleTitle, sampleFooter, leadInputs, draftBody,
  readySms, failedSms, failureReason, fileName, buildInsuranceSample,
};
