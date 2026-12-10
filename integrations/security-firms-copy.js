'use strict';

/**
 * Security Firms Campaign copy (owner brief 2026-12-09): one 3-email sequence
 * with a per-lead opener line and merge values.
 *
 *   Email 1 (day 0)  subject "quick question"
 *   Email 2 (day 3)  same thread, no new subject (the agent sends "Re: quick question")
 *   Email 3 (day 7)  same thread, no new subject
 *
 * The wording below is the owner's, exactly as given (lowercase is
 * intentional). Changing a word is a new version beside v1 (a reviewed source
 * change), never an edit of v1: a lead keeps the version it was assigned.
 *
 * Per-lead values (sealed on the lead's profile as copy_* fields):
 *   first_name     cleaned first name; blank means the greeting is "hey there"
 *   metro          the lead's metro in lowercase ("houston"); "your area" when none is known
 *   role           the current sales/BD posting's title in lowercase; only for opener rule 1
 *   licence_state  the new licence's state, lowercase full name; only for opener rule 3
 *   opener_rule    1-8 or "none": which opener line Email 1 carries
 *   tier           T1, T2 or T3 (owner's signal points; record only, never printed)
 *
 * Opener rules (first match wins; chosen offline from the signal check):
 *   1 a current sales/BD posting with a real title
 *   2 current client-facing ads confirmed theirs
 *   3 a new licence in the last 24 months
 *   4 5+ guard postings in 90 days
 *   5 2+ branches
 *   6 covers dispensaries
 *   7 does construction site security
 *   8 a real metro and no other signal
 *   none: Email 1 goes straight from the greeting to the offer.
 * The federal "contract ending" signal is never an opener.
 *
 * The ScaleLab compliance footer is appended at render by the caller, as for
 * every other ScaleLab campaign; the templates carry none.
 *
 * Pure: no I/O. Leaf module.
 */

const STEPS = Object.freeze([1, 2, 3]);
const OPENER_RULES = Object.freeze(['1', '2', '3', '4', '5', '6', '7', '8', 'none']);
const TIERS = Object.freeze(['T1', 'T2', 'T3']);
const METRO_FALLBACK = 'your area';
const SUBJECT_MAX = 45;
const LICENCE_STATES = Object.freeze(['california', 'illinois']);
const PLACEHOLDER = /{{\s*(\w+)\s*}}/g;
const KNOWN_PLACEHOLDERS = new Set(['first_name', 'metro', 'role', 'licence_state', 'opener']);

// ── THE COPY ─────────────────────────────────────────────────────────────────
const V1 = Object.freeze({
  subject: 'quick question',
  emails: Object.freeze({
    1: `hey {{first_name}},

{{opener}}

if i could put 15 property managers looking for a new guard company on your calendar in the next 90 days, would that be worth a look?

if we don't hit 15, you're refunded for every one we miss.

Deins`,
    2: `hey {{first_name}}, bumping this.

we contact property managers, construction companies and hoas in your area every weekday, and only book the ones looking to switch or add a guard company.

if they don't show, it doesn't count toward your 15.

worth a look?

p.s. not sure if {{metro}} has enough demand? reply with "more info" and i'll show you how many property managers we'd reach there.

Deins`,
    3: `hey {{first_name}}, closing the loop.

is landing more guard contracts in 2027 a priority? a "yes" or "no" is all i need.

Deins`,
  }),
  openers: Object.freeze({
    1: "saw the {{role}} posting. sounds like you're pushing for more contracts.",
    2: 'saw you guys are running google ads.',
    3: 'saw you just got licensed in {{licence_state}}.',
    4: 'saw you guys are hiring a lot of officers right now.',
    5: 'saw you guys run a few locations.',
    6: 'saw you guys cover dispensaries.',
    7: 'saw you guys do construction site security.',
    8: 'came across you guys looking at security companies in {{metro}}.',
  }),
});

const SF_COPY = Object.freeze({ current: 'v1', versions: Object.freeze({ v1: V1 }) });

function copyVersionText(copyVersion) {
  return Object.prototype.hasOwnProperty.call(SF_COPY.versions, copyVersion) ? SF_COPY.versions[copyVersion] : null;
}
function currentCopyVersion() { return SF_COPY.current; }

// ── per-lead values ──────────────────────────────────────────────────────────
const FIRST_NAME = /^[A-Z][A-Za-z.'-]{0,29}$/;
const METRO = /^[a-z][a-z .'-]{0,24}[a-z.]$/;
const ROLE = /^[a-z][a-z0-9 &/'.-]{0,58}[a-z0-9]$/;
const text = value => (value === null || value === undefined ? '' : String(value));

/** Why these per-lead values cannot fill the sequence, or null. Pure. */
function copyVarsProblem(vars = {}) {
  const firstName = text(vars.first_name);
  const metro = text(vars.metro);
  const role = text(vars.role);
  const licenceState = text(vars.licence_state);
  const rule = text(vars.opener_rule);
  const tier = text(vars.tier);
  if (firstName && !FIRST_NAME.test(firstName)) return 'first_name is not a clean first name';
  // A single initial ("J.") is not a name: those leads use the "there" fallback.
  if (firstName && firstName.replace(/[^A-Za-z]/g, '').length < 2) return 'first_name is not a clean first name';
  // Letter-pair nicknames (TJ, J.J.) are allowed; a longer all-capitals name is not.
  if (firstName.replace(/[^A-Za-z]/g, '').length > 3 && firstName === firstName.toUpperCase()) return 'first_name is all capitals';
  if (metro !== METRO_FALLBACK && !METRO.test(metro)) return 'metro must be a lowercase city name or "your area"';
  if (!OPENER_RULES.includes(rule)) return 'unknown opener rule';
  if (!TIERS.includes(tier)) return 'unknown tier';
  if (rule === '1') { if (!ROLE.test(role)) return 'opener rule 1 needs a real lowercase role title'; } else if (role) return 'role is only for opener rule 1';
  if (rule === '3') { if (!LICENCE_STATES.includes(licenceState)) return 'opener rule 3 needs the licence state'; } else if (licenceState) return 'licence_state is only for opener rule 3';
  if (rule === '8' && metro === METRO_FALLBACK) return 'opener rule 8 needs a real metro';
  return null;
}

const fill = (template, values) => template.replace(PLACEHOLDER, (whole, name) => (
  Object.prototype.hasOwnProperty.call(values, name) ? values[name] : whole));

/** Why an assembled email (before the footer) breaks the copy rules, or null. Pure. */
function sfCopyProblem({ subject, body, step } = {}) {
  const all = `${text(subject)}\n${text(body)}`;
  if (/{{|}}/.test(all)) return 'unmerged placeholder';
  if (/\n\s*\n\s*\n/.test(text(body))) return 'double blank line';
  if (/\bhey\s*,/.test(text(body))) return 'empty greeting';
  if (Number(step) === 1 && (!text(subject) || text(subject).length > SUBJECT_MAX)) return 'Email 1 needs a subject of at most 45 characters';
  return null;
}

/**
 * One email of the sequence. Returns { subject, body, core } (subject on every
 * step; the agent threads Emails 2 and 3 as "Re: <subject>"). Throws when the
 * values cannot fill it. `appendFooter(body)` adds the compliance footer.
 */
function renderSecurityFirmsCopy({ copyVersion, step, vars = {}, appendFooter } = {}) {
  const copy = copyVersionText(copyVersion);
  if (!copy) throw new Error(`Security Firms Campaign copy version ${copyVersion || '(blank)'} does not exist`);
  if (!STEPS.includes(Number(step))) throw new Error(`Security Firms Campaign has no Email ${step}`);
  const problem = copyVarsProblem(vars);
  if (problem) throw new Error(`Security Firms Campaign copy refused: ${problem}`);
  const values = {
    first_name: text(vars.first_name) || 'there',
    metro: text(vars.metro),
    role: text(vars.role),
    licence_state: text(vars.licence_state),
  };
  let template = copy.emails[Number(step)];
  if (Number(step) === 1) {
    const rule = text(vars.opener_rule);
    template = rule === 'none' ? template.replace('{{opener}}\n\n', '') : template.replace('{{opener}}', copy.openers[rule]);
  }
  const subject = fill(copy.subject, values);
  const core = fill(template, values);
  const coreProblem = sfCopyProblem({ subject, body: core, step });
  if (coreProblem) throw new Error(`Security Firms Campaign Email ${step} refused: ${coreProblem}`);
  return { subject, body: typeof appendFooter === 'function' ? appendFooter(core) : core, core };
}

// Load-time check: only known placeholders, and each email ends with the signature.
for (const [version, copy] of Object.entries(SF_COPY.versions)) {
  for (const template of [copy.subject, ...Object.values(copy.emails), ...Object.values(copy.openers)]) {
    for (const [, name] of template.matchAll(PLACEHOLDER)) {
      if (!KNOWN_PLACEHOLDERS.has(name)) throw new Error(`Security Firms Campaign copy ${version} has an unknown placeholder {{${name}}}`);
    }
  }
  for (const step of STEPS) if (!copy.emails[step].endsWith('\n\nDeins')) throw new Error(`Security Firms Campaign copy ${version} Email ${step} must end with the signature`);
}

module.exports = {
  SF_COPY, STEPS, OPENER_RULES, TIERS, METRO_FALLBACK, SUBJECT_MAX, LICENCE_STATES,
  copyVersionText, currentCopyVersion, copyVarsProblem, sfCopyProblem, renderSecurityFirmsCopy,
};
