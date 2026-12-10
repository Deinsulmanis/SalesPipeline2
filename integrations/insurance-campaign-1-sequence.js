'use strict';

/**
 * Insurance Campaign 1 sequence copy (owner brief 2026-12-08): one 3-email
 * sequence with a per-lead opener line and merge values, assigned to every
 * Insurance Campaign 1 lead as variant `sequence_1`. It sits beside the older
 * per-hook copy (insurance-campaign-1-copy.js), which it does not change.
 *
 *   Email 1 (day 0)  subject "workers' comp renewals in {{state}}"
 *   Email 2 (day 3)  same thread (the agent sends "Re: <Email 1 subject>")
 *   Email 3 (day 7)  same thread
 *
 * The wording below is the owner's, exactly as given (lowercase is
 * intentional). Changing a word is a new version beside v1 (a reviewed source
 * change), never an edit of v1: a lead keeps the version it was assigned.
 *
 * Per-lead values (sealed on the lead's profile as copy_* fields):
 *   first_name   cleaned first name; blank means the greeting is "hey there"
 *   state        the lead's state, full name in lowercase ("texas"); "your state" when none is known
 *   role         the current hiring posting's job title in lowercase; only for opener rule 1
 *   opener_rule  1-7 or "none": which opener line Email 1 carries
 *   ad_platform  "google" or "facebook"; only for opener rule 2
 *   mechanism    "tx" (Texas) or "other": which Email 2 mechanism line
 *   tier         T1 / T2 / T3 (record only, never printed)
 *
 * Opener rules (first match wins; chosen offline from the lead's data):
 *   1 hiring a producer / sales / account role (current posting, real title)
 *   2 Google or Meta ads confirmed active by Adyntel
 *   3 writes workers' comp for contractors
 *   4 writes for trucking companies
 *   5 writes for manufacturers
 *   6 workers' comp focus
 *   7 a real state and no other signal
 *   none: Email 1 goes straight from the greeting to the offer.
 *
 * The ScaleLab compliance footer (company, mailing address, commercial notice,
 * unsubscribe line, "Ref: SA-48271" last) is appended at render by the caller,
 * as for every other ScaleLab campaign; the templates carry none.
 *
 * Pure: no I/O. Leaf module.
 */

const SEQUENCE_VARIANT = 'sequence_1';
const STEPS = Object.freeze([1, 2, 3]);
const OPENER_RULES = Object.freeze(['1', '2', '3', '4', '5', '6', '7', 'none']);
const AD_PLATFORMS = Object.freeze(['google', 'facebook']);
const MECHANISMS = Object.freeze(['tx', 'other']);
const TIERS = Object.freeze(['T1', 'T2', 'T3']);
const STATE_FALLBACK = 'your state';
const SUBJECT_MAX = 45;
const PLACEHOLDER = /{{\s*(\w+)\s*}}/g;
const KNOWN_PLACEHOLDERS = new Set(['first_name', 'state', 'role', 'opener', 'mechanism']);
const DASHES = /[‒–—―−]/;

const STATE_NAMES = Object.freeze({
  AL: 'alabama', AK: 'alaska', AZ: 'arizona', AR: 'arkansas', CA: 'california', CO: 'colorado', CT: 'connecticut',
  DE: 'delaware', FL: 'florida', GA: 'georgia', HI: 'hawaii', ID: 'idaho', IL: 'illinois', IN: 'indiana', IA: 'iowa',
  KS: 'kansas', KY: 'kentucky', LA: 'louisiana', ME: 'maine', MD: 'maryland', MA: 'massachusetts', MI: 'michigan',
  MN: 'minnesota', MS: 'mississippi', MO: 'missouri', MT: 'montana', NE: 'nebraska', NV: 'nevada', NH: 'new hampshire',
  NJ: 'new jersey', NM: 'new mexico', NY: 'new york', NC: 'north carolina', ND: 'north dakota', OH: 'ohio',
  OK: 'oklahoma', OR: 'oregon', PA: 'pennsylvania', RI: 'rhode island', SC: 'south carolina', SD: 'south dakota',
  TN: 'tennessee', TX: 'texas', UT: 'utah', VT: 'vermont', VA: 'virginia', WA: 'washington', WV: 'west virginia',
  WI: 'wisconsin', WY: 'wyoming',
});
const STATE_VALUES = new Set(Object.values(STATE_NAMES));

// ── THE COPY ─────────────────────────────────────────────────────────────────
const V1 = Object.freeze({
  subject: "workers' comp renewals in {{state}}",
  emails: Object.freeze({
    1: `hey {{first_name}},

{{opener}}

we book insurance agents meetings with employers with 50+ staff whose workers' comp renews in the next 90 days.

that's 20 of them over the next 90 days. if we don't hit 20, you're refunded for every one we miss.

we're live within 2 weeks. we set it all up and handle every reply, you just show up and quote.

open to a quick chat?

Deins`,
    2: `hey {{first_name}}, following up on this.

{{mechanism}}

all the risk is on us. we only count meetings with employers whose policy is coming up and who actually show up. if we come up short of 20, you're refunded the difference.

open to it?

p.s. not sure how many employers we'd reach in {{state}}? reply with "more info" and i'll show you the number.

Deins`,
    3: `hey {{first_name}}, closing the loop.

is growing your commercial book in 2027 a priority? a "yes" or "no" is all i need.

Deins`,
  }),
  openers: Object.freeze({
    1: "saw the {{role}} posting. they're gonna need meetings to run.",
    '2:google': 'saw you guys are running google ads.',
    '2:facebook': 'saw you guys are running facebook ads.',
    3: "saw you guys write workers' comp for contractors.",
    4: 'saw you write for trucking companies.',
    5: 'saw you write for manufacturers.',
    6: "saw workers' comp is a big part of your book.",
    7: 'came across you guys looking at commercial agencies in {{state}}.',
  }),
  mechanisms: Object.freeze({
    tx: "we use state filings to find employers whose workers' comp renews in the next few months, and reach them before their current agent does.",
    other: 'we find employers in your state that fit what you write, and reach the owners before their renewal comes up.',
  }),
});

const SEQUENCE_COPY = Object.freeze({ current: 'v1', versions: Object.freeze({ v1: V1 }) });

function sequenceCopyVersion(copyVersion) {
  return Object.prototype.hasOwnProperty.call(SEQUENCE_COPY.versions, String(copyVersion || ''))
    ? SEQUENCE_COPY.versions[String(copyVersion)] : null;
}
function currentSequenceVersion() { return SEQUENCE_COPY.current; }

// ── per-lead values ──────────────────────────────────────────────────────────
// One or two name parts, each starting with a capital ("Mary Ann", "T.J.", "Mary-Kate", "O'Neil").
const FIRST_NAME = /^[A-Z][A-Za-z.'-]*(?: [A-Z][A-Za-z.'-]*)?$/;
const FIRST_NAME_MAX = 30;
const ROLE = /^[a-z][a-z0-9 &/'.-]{0,58}[a-z0-9]$/;
// Rule 1 is only for a producer, sales or account role (owner brief 2026-12-08).
const ROLE_KIND = /\b(?:producer|sales|account|business development|agent|advisor|executive|representative)\b/;
const text = value => (value === null || value === undefined ? '' : String(value));
const letters = value => value.replace(/[^A-Za-z]/g, '');

/**
 * The first name as the greeting prints it, or '' (the "hey there" fallback).
 * Spacing collapsed; a trailing initial dropped ("Pat Q." -> "Pat");
 * a part typed all in lower case or all in capitals gets a capital ("john" ->
 * "John", "MORGAN" -> "Morgan"); letter-pair nicknames ("TJ", "T.J.") stay; a
 * mixed-case part stays as typed. A bracketed nickname is dropped ("Robert
 * (Bob)" -> "Robert") and an emoji at either end of the name is removed
 * ("🤟Daniel" -> "Daniel"). Initials only, digits or other symbols -> ''. Pure.
 */
function cleanFirstName(raw) {
  let value = text(raw).replace(/\s*\([^()]*\)\s*/g, ' ').replace(/^[\p{Extended_Pictographic}\p{Emoji_Modifier}\u200d\ufe0f\s]+|[\p{Extended_Pictographic}\p{Emoji_Modifier}\u200d\ufe0f\s]+$/gu, '').replace(/\s+/g, ' ').trim();
  if (!value) return '';
  const parts = value.split(' ');
  while (parts.length > 1 && /^[A-Za-z]\.?$/.test(parts[parts.length - 1])) parts.pop();
  if (parts.length > 2) return '';
  const fixed = parts.map(part => {
    const only = letters(part);
    if (only.length <= 3 && part === part.toUpperCase()) return part; // TJ, J.J., TJ.
    if (part === part.toLowerCase() || part === part.toUpperCase()) return part.charAt(0).toUpperCase() + part.slice(1).toLowerCase();
    return part;
  });
  value = fixed.join(' ');
  return firstNameProblem(value) ? '' : value;
}

function firstNameProblem(firstName) {
  if (!firstName) return null;
  if (firstName.length > FIRST_NAME_MAX || !FIRST_NAME.test(firstName)) return 'first_name is not a clean first name';
  // A single initial ("J.") is not a name: those leads greet "there".
  if (firstName.split(' ').some(part => letters(part).length < 2)) return 'first_name is not a clean first name';
  // Letter-pair nicknames (TJ, J.J.) are allowed; a longer all-capitals name is not.
  if (firstName.split(' ').some(part => letters(part).length > 3 && part === part.toUpperCase())) return 'first_name is all capitals';
  return null;
}

/** The state's full name in lowercase for a two-letter code, or '' when it is not a US state. Pure. */
function stateNameFor(code) {
  return STATE_NAMES[text(code).trim().toUpperCase()] || '';
}

/** Why these per-lead values cannot fill the sequence, or null. Pure. */
function sequenceVarsProblem(vars) {
  if (!vars || typeof vars !== 'object') return 'no copy values';
  const firstName = text(vars.first_name);
  const state = text(vars.state);
  const role = text(vars.role);
  const rule = text(vars.opener_rule);
  const platform = text(vars.ad_platform);
  const mechanism = text(vars.mechanism);
  const tier = text(vars.tier);
  const nameProblem = firstNameProblem(firstName);
  if (nameProblem) return nameProblem;
  if (state !== STATE_FALLBACK && !STATE_VALUES.has(state)) return 'state must be a US state name in lowercase or "your state"';
  if (`workers' comp renewals in ${state}`.length > SUBJECT_MAX) return `subject would be longer than ${SUBJECT_MAX} characters`;
  if (!OPENER_RULES.includes(rule)) return 'unknown opener rule';
  if (rule === '1') {
    if (!ROLE.test(role) || !ROLE_KIND.test(role)) return 'opener rule 1 needs a real lowercase producer, sales or account title';
  } else if (role) return 'role is only for opener rule 1';
  if (rule === '2') { if (!AD_PLATFORMS.includes(platform)) return 'opener rule 2 needs the ad platform (google or facebook)'; } else if (platform) return 'ad_platform is only for opener rule 2';
  if (rule === '7' && state === STATE_FALLBACK) return 'opener rule 7 needs a real state';
  if (!MECHANISMS.includes(mechanism)) return 'unknown mechanism';
  if ((mechanism === 'tx') !== (state === 'texas')) return 'the tx mechanism is exactly for Texas leads';
  if (!TIERS.includes(tier)) return 'unknown tier';
  return null;
}

const fill = (template, values) => template.replace(PLACEHOLDER, (whole, name) => (
  Object.prototype.hasOwnProperty.call(values, name) ? values[name] : whole));

/** Why an assembled email (before the footer) breaks the copy rules, or null. Pure. */
function sequenceCopyProblem({ subject, body, step } = {}) {
  const all = `${text(subject)}\n${text(body)}`;
  if (!text(body).trim()) return 'body is empty';
  if (/{{|}}/.test(all)) return 'unmerged placeholder';
  if (/\n\s*\n\s*\n/.test(text(body))) return 'double blank line';
  if (/\bhey\s*,/.test(text(body))) return 'empty greeting';
  if (DASHES.test(all)) return 'copy contains an en or em dash';
  if (/staffing agenc|employer accounts|receptionist|missed calls?/i.test(all)) return 'body contains another offer\'s language';
  if (Number(step) === 1 && (!text(subject) || text(subject).length > SUBJECT_MAX)) return `Email 1 needs a subject of at most ${SUBJECT_MAX} characters`;
  return null;
}

const escapeHtml = value => String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/**
 * One email of the sequence. Returns { subject, body, core, html } (subject on
 * every step; the agent threads Emails 2 and 3 as "Re: <subject>"). Throws when
 * the values cannot fill it. `appendFooter(body)` adds the compliance footer.
 */
function renderInsuranceSequence({ copyVersion, step, vars, appendFooter } = {}) {
  const copy = sequenceCopyVersion(copyVersion);
  if (!copy) throw new Error(`Insurance Campaign 1 sequence copy version ${copyVersion || '(blank)'} does not exist`);
  if (!STEPS.includes(Number(step))) throw new Error(`Insurance Campaign 1 sequence has no Email ${step}`);
  const problem = sequenceVarsProblem(vars);
  if (problem) throw new Error(`Insurance Campaign 1 sequence copy refused: ${problem}`);
  const values = {
    first_name: text(vars.first_name) || 'there',
    state: text(vars.state),
    role: text(vars.role),
    mechanism: copy.mechanisms[text(vars.mechanism)],
  };
  let template = copy.emails[Number(step)];
  if (Number(step) === 1) {
    const rule = text(vars.opener_rule);
    const key = rule === '2' ? `2:${text(vars.ad_platform)}` : rule;
    template = rule === 'none' ? template.replace('{{opener}}\n\n', '') : template.replace('{{opener}}', copy.openers[key]);
  }
  const subject = fill(copy.subject, values);
  const core = fill(template, values);
  const coreProblem = sequenceCopyProblem({ subject, body: core, step });
  if (coreProblem) throw new Error(`Insurance Campaign 1 sequence Email ${step} refused: ${coreProblem}`);
  const body = typeof appendFooter === 'function' ? appendFooter(core) : core;
  const html = escapeHtml(body).split('\n\n').map(p => `<p>${p.replace(/\n/g, '<br>')}</p>`).join('\n');
  return { subject, body, core, html };
}

// Load-time check: only known placeholders, and each email ends with the signature.
for (const [version, copy] of Object.entries(SEQUENCE_COPY.versions)) {
  const templates = [copy.subject, ...Object.values(copy.emails), ...Object.values(copy.openers), ...Object.values(copy.mechanisms)];
  for (const template of templates) {
    for (const [, name] of template.matchAll(PLACEHOLDER)) {
      if (!KNOWN_PLACEHOLDERS.has(name)) throw new Error(`Insurance Campaign 1 sequence copy ${version} has an unknown placeholder {{${name}}}`);
    }
    if (DASHES.test(template)) throw new Error(`Insurance Campaign 1 sequence copy ${version} contains an en or em dash`);
  }
  for (const step of STEPS) {
    if (!copy.emails[step].endsWith('\n\nDeins')) throw new Error(`Insurance Campaign 1 sequence copy ${version} Email ${step} must end with the signature`);
  }
}

module.exports = {
  SEQUENCE_VARIANT, SEQUENCE_COPY, STEPS, OPENER_RULES, AD_PLATFORMS, MECHANISMS, TIERS, STATE_FALLBACK, SUBJECT_MAX, STATE_NAMES,
  sequenceCopyVersion, currentSequenceVersion, cleanFirstName, firstNameProblem, stateNameFor,
  sequenceVarsProblem, sequenceCopyProblem, renderInsuranceSequence,
};
