'use strict';

/**
 * Re-engagement Staffing Campaign copy (owner brief 2026-12-10; final copy v1
 * locked by the owner 2026-12-11): one 3-email sequence for staffing agencies
 * first mailed by Industrial Staffing Agency (V1,
 * industrial_staffing_employer_acquisition_v1) in Sep–Oct 2026.
 *
 * v1 is LOCKED: test RS-C9 pins its exact text by SHA-256. Do not edit it; a
 * wording change is a new version (v2) beside it, with the owner's approval.
 *
 *   Email 1 (day 0)                              subject "employer meetings in q1"
 *   Email 2 (3 business days after Email 1)      same thread ("Re: <Email 1 subject>")
 *   Email 3 (4 business days after Email 2)      same thread
 *
 * The wording below is the owner's, exactly as given: lowercase is intentional,
 * Email 1 ends with "Deins", Emails 2 and 3 carry no sign-off. Changing a word
 * is a new version beside v1 (a reviewed source change), never an edit of v1: a
 * lead keeps the version it was assigned.
 *
 * Two per-lead values, and no company-name merge field anywhere:
 *   first_name  the contact's first name; blank when missing or unclear, and
 *               then the greeting is "hey there," ("hey there, following up on
 *               this." in Email 2, "hey there, closing the loop." in Email 3)
 *   metro       the lead's city in lowercase ("columbus"); "your area" when
 *               none is known. Printed only in Email 2's p.s.
 *
 * The ScaleLab compliance footer (company, mailing address, commercial notice,
 * unsubscribe line, "Ref: SA-48271" last) is appended at render by the caller,
 * as for every other ScaleLab campaign; the templates carry none.
 *
 * Pure: no I/O. Leaf module.
 */

const STEPS = Object.freeze([1, 2, 3]);
const METRO_FALLBACK = 'your area';
const GREETING_FALLBACK = 'there';
// Business days after the previous email (Email 1 is day 0). Recorded here; no send path reads it yet.
const CADENCE_BUSINESS_DAYS = Object.freeze({ 1: 0, 2: 3, 3: 4 });
const PLACEHOLDER = /{{\s*(\w+)\s*}}/g;
const KNOWN_PLACEHOLDERS = new Set(['first_name', 'metro']);

// ── THE COPY ─────────────────────────────────────────────────────────────────
const V1 = Object.freeze({
  subject: 'employer meetings in q1',
  emails: Object.freeze({
    1: `hey {{first_name}},

reached out in the fall about booking employer meetings for you. probably got buried, no worries.

we've changed how we do it. we book you 15 meetings with employers hiring the roles you already place, over the next 90 days. if we don't hit 15, you're refunded for every one we miss.

we handle the outreach and every reply, you just show up and pitch.

open to a quick chat?

Deins`,
    2: `hey {{first_name}}, following up on this.

we find employers in your area with open job posts for the roles you staff, and reach the people who pick staffing vendors.

we only count meetings with employers that have open roles and actually show up. come up short of 15, you get refunded the difference.

worth a look?

p.s. not sure there's enough demand in {{metro}}? reply "more info" and i'll show you how many employers are hiring your roles there.`,
    3: `hey {{first_name}}, closing the loop.

is landing new employer accounts a priority for q1? a "yes" or "no" is all i need.`,
  }),
});

const RS_COPY = Object.freeze({ current: 'v1', versions: Object.freeze({ v1: V1 }) });

function copyVersionText(copyVersion) {
  return Object.prototype.hasOwnProperty.call(RS_COPY.versions, copyVersion) ? RS_COPY.versions[copyVersion] : null;
}
function currentCopyVersion() { return RS_COPY.current; }

// ── per-lead values ──────────────────────────────────────────────────────────
const FIRST_NAME = /^[A-Z][A-Za-z.'-]{0,29}$/;
const METRO = /^[a-z][a-z .'-]{0,24}[a-z.]$/;
const NOT_A_CITY = /\b(area|metro|metropolitan|region|county|greater|united states)\b/;
const text = value => (value === null || value === undefined ? '' : String(value));

/** Why a first_name value cannot fill the greeting, or null ('' is allowed: "hey there,"). Pure. */
function firstNameProblem(value) {
  const firstName = text(value);
  if (!firstName) return null;
  if (!FIRST_NAME.test(firstName)) return 'first_name is not a clean first name';
  // A single initial ("J.") is not a name: such a lead is greeted "hey there,".
  if (firstName.replace(/[^A-Za-z]/g, '').length < 2) return 'first_name is not a clean first name';
  // Letter-pair nicknames (TJ, J.J.) are allowed; a longer all-capitals name is not.
  if (firstName.replace(/[^A-Za-z]/g, '').length > 3 && firstName === firstName.toUpperCase()) return 'first_name is all capitals';
  return null;
}

/** Why a metro value cannot fill Email 2's p.s., or null. Pure. */
function metroProblem(value) {
  const metro = text(value);
  if (metro === METRO_FALLBACK) return null;
  if (!METRO.test(metro) || NOT_A_CITY.test(metro)) return 'metro must be a lowercase city name or "your area"';
  return null;
}

/** Why these per-lead values cannot fill the sequence, or null. Pure. */
function copyVarsProblem(vars = {}) {
  return firstNameProblem(vars.first_name) || metroProblem(vars.metro);
}

// ── deriving the values from a source lead (used by the reviewed dry run) ────
const US_STATES = Object.freeze(['alabama', 'alaska', 'arizona', 'arkansas', 'california', 'colorado', 'connecticut', 'delaware',
  'florida', 'georgia', 'hawaii', 'idaho', 'illinois', 'indiana', 'iowa', 'kansas', 'kentucky', 'louisiana', 'maine', 'maryland',
  'massachusetts', 'michigan', 'minnesota', 'mississippi', 'missouri', 'montana', 'nebraska', 'nevada', 'new hampshire',
  'new jersey', 'new mexico', 'new york', 'north carolina', 'north dakota', 'ohio', 'oklahoma', 'oregon', 'pennsylvania',
  'rhode island', 'south carolina', 'south dakota', 'tennessee', 'texas', 'utah', 'vermont', 'virginia', 'washington',
  'west virginia', 'wisconsin', 'wyoming', 'district of columbia']);
const US_STATE_CODES = Object.freeze(['AL', 'AK', 'AZ', 'AR', 'CA', 'CO', 'CT', 'DE', 'FL', 'GA', 'HI', 'ID', 'IL', 'IN', 'IA', 'KS',
  'KY', 'LA', 'ME', 'MD', 'MA', 'MI', 'MN', 'MS', 'MO', 'MT', 'NE', 'NV', 'NH', 'NJ', 'NM', 'NY', 'NC', 'ND', 'OH', 'OK', 'OR', 'PA',
  'RI', 'SC', 'SD', 'TN', 'TX', 'UT', 'VT', 'VA', 'WA', 'WV', 'WI', 'WY', 'DC']);
const COUNTRY = /^(united states( of america)?|usa|us)$/i;

/**
 * City and state from a stored location: "Columbus, Ohio, United States",
 * "Columbus, OH", "Columbus" or "Ohio, United States" (state only: no city).
 */
function parseLocation(location) {
  const parts = text(location).split(',').map(part => part.trim()).filter(Boolean);
  while (parts.length && COUNTRY.test(parts[parts.length - 1])) parts.pop();
  if (!parts.length) return { city: '', state: '' };
  const last = parts[parts.length - 1];
  const stateName = US_STATES.indexOf(last.toLowerCase());
  const stateCode = US_STATE_CODES.indexOf(last.toUpperCase());
  let state = '';
  if (stateName >= 0) state = US_STATE_CODES[stateName];
  else if (stateCode >= 0 && parts.length > 1) state = US_STATE_CODES[stateCode];
  if (parts.length === 1) return { city: stateName >= 0 ? '' : parts[0], state }; // "New York" alone is read as the state
  return { city: parts[0], state };
}

/** The metro value for a stored location: its city in lowercase, or "your area". Pure. */
function metroFromLocation(location) {
  const city = parseLocation(location).city.toLowerCase().replace(/\s+/g, ' ').replace(/ township$/, '').trim();
  if (!city || metroProblem(city)) return METRO_FALLBACK;
  return city;
}

/** The first_name value for a stored contact name: its first word when clean, else '' ("hey there,"). Pure. */
function firstNameFromContactName(contactName) {
  const first = text(contactName).trim().split(/\s+/)[0] || '';
  return first && !firstNameProblem(first) ? first : '';
}

const fill = (template, values) => template.replace(PLACEHOLDER, (whole, name) => (
  Object.prototype.hasOwnProperty.call(values, name) ? values[name] : whole));

/** Why an assembled email (before the footer) breaks the copy rules, or null. Pure. */
function rsCopyProblem({ subject, body, step } = {}) {
  const all = `${text(subject)}\n${text(body)}`;
  if (/{{|}}/.test(all)) return 'unmerged placeholder';
  if (/\n\s*\n\s*\n/.test(text(body))) return 'double blank line';
  if (/\bhey\s*,/.test(text(body))) return 'empty greeting';
  if (!text(body).startsWith('hey ')) return 'every email opens with its greeting';
  if (Number(step) === 1 && !Object.values(RS_COPY.versions).some(copy => copy.subject === text(subject))) return 'Email 1 subject is not the approved subject';
  return null;
}

/**
 * One email of the sequence. Returns { subject, body, core } (subject on every
 * step; the agent threads Emails 2 and 3 as "Re: <subject>"). Throws when the
 * values cannot fill it. `appendFooter(body)` adds the compliance footer.
 */
function renderReengagementStaffingCopy({ copyVersion, step, vars = {}, appendFooter } = {}) {
  const copy = copyVersionText(copyVersion);
  if (!copy) throw new Error(`Re-engagement Staffing copy version ${copyVersion || '(blank)'} does not exist`);
  if (!STEPS.includes(Number(step))) throw new Error(`Re-engagement Staffing has no Email ${step}`);
  const problem = copyVarsProblem(vars);
  if (problem) throw new Error(`Re-engagement Staffing copy refused: ${problem}`);
  const values = { first_name: text(vars.first_name) || GREETING_FALLBACK, metro: text(vars.metro) };
  const subject = fill(copy.subject, values);
  const core = fill(copy.emails[Number(step)], values);
  const coreProblem = rsCopyProblem({ subject, body: core, step });
  if (coreProblem) throw new Error(`Re-engagement Staffing Email ${step} refused: ${coreProblem}`);
  return { subject, body: typeof appendFooter === 'function' ? appendFooter(core) : core, core };
}

// Load-time check: only known placeholders; no company merge field; every template lowercase apart from the sign-off.
for (const [version, copy] of Object.entries(RS_COPY.versions)) {
  for (const template of [copy.subject, ...Object.values(copy.emails)]) {
    for (const [, name] of template.matchAll(PLACEHOLDER)) {
      if (!KNOWN_PLACEHOLDERS.has(name)) throw new Error(`Re-engagement Staffing copy ${version} has an unknown placeholder {{${name}}}`);
    }
    if (template.replace(/\n\nDeins$/, '') !== template.replace(/\n\nDeins$/, '').toLowerCase()) {
      throw new Error(`Re-engagement Staffing copy ${version} must stay lowercase`);
    }
  }
  if (!copy.emails[1].endsWith('\n\nDeins')) throw new Error(`Re-engagement Staffing copy ${version} Email 1 must end with the signature`);
}

module.exports = {
  RS_COPY, STEPS, METRO_FALLBACK, GREETING_FALLBACK, CADENCE_BUSINESS_DAYS,
  copyVersionText, currentCopyVersion, copyVarsProblem, firstNameProblem, metroProblem, rsCopyProblem, renderReengagementStaffingCopy,
  parseLocation, metroFromLocation, firstNameFromContactName,
};
