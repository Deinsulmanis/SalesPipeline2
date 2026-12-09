'use strict';

/**
 * Commercial Roofing copy (owner brief 2026-12-08): one 3-email sequence with a
 * per-lead opener line and merge values.
 *
 *   Email 1 (day 0)  subject "commercial work in {{metro}}"
 *   Email 2 (day 3)  same thread (the agent sends "Re: <Email 1 subject>")
 *   Email 3 (day 7)  same thread
 *
 * The wording below is the owner's, exactly as given (lowercase is
 * intentional). Changing a word is a new version beside v1 (a reviewed source
 * change), never an edit of v1: a lead keeps the version it was assigned.
 *
 * Per-lead values (sealed on the lead's profile as copy_* fields):
 *   first_name   cleaned first name; blank means the greeting is "hey there"
 *   metro        the lead's metro in lowercase ("dallas"); "your area" when none is known
 *   role         the hiring posting's job title in lowercase; only for opener rule 1
 *   opener_rule  1-7 or "none": which opener line Email 1 carries
 *   condo_keyword the website keyword behind opener rule 3 (record only, never printed)
 *
 * Opener rules (first match wins; chosen offline from the lead's data):
 *   1 hiring a sales/BD/estimator role with a real title
 *   2 paid ads on file
 *   3 Florida lead whose website mentions condos / HOAs / high-rises
 *   4 Denver-metro lead
 *   5 a named 2026 storm on file for the metro
 *   6 mixed residential + commercial firm
 *   7 a real metro and no other signal
 *   none: Email 1 goes straight from the greeting to the offer.
 *
 * The ScaleLab compliance footer (company, mailing address, commercial
 * notice, unsubscribe line, "Ref: SA-48271" last) is appended at render by the
 * caller, as for every other ScaleLab campaign; the templates carry none.
 *
 * Pure: no I/O. Leaf module.
 */

const STEPS = Object.freeze([1, 2, 3]);
const OPENER_RULES = Object.freeze(['1', '2', '3', '4', '5', '6', '7', 'none']);
const METRO_FALLBACK = 'your area';
const SUBJECT_MAX = 45;
const CONDO_KEYWORDS = Object.freeze(['condo', 'condominium', 'HOA', 'homeowners association', 'high-rise']);
const PLACEHOLDER = /{{\s*(\w+)\s*}}/g;
const KNOWN_PLACEHOLDERS = new Set(['first_name', 'metro', 'role', 'opener']);

// ── THE COPY ─────────────────────────────────────────────────────────────────
const V1 = Object.freeze({
  subject: 'commercial work in {{metro}}',
  emails: Object.freeze({
    1: `hey {{first_name}},

{{opener}}

we book commercial roofers meetings with property managers who are actively looking for bids on roof work.

that's 20 of them over the next 90 days. if we don't hit 20, you're refunded for every one we miss.

we're live within 2 weeks. we set it all up and handle every reply, you just show up and quote.

open to a quick chat?

Deins`,
    2: `hey {{first_name}}, following up on this.

we use permit records to find buildings that are due for a new roof, and go after those property managers first.

all the risk is on us. we only count meetings with property managers who are taking bids on roof work and actually show up. if we come up short of 20, you're refunded the difference.

open to it?

p.s. not sure if {{metro}} has enough demand? reply with "more info" and i'll show you exactly how many property managers we'd reach there.

Deins`,
    3: `hey {{first_name}}, closing the loop.

is more commercial work in 2027 a priority? a "yes" or "no" is all i need.

Deins`,
  }),
  openers: Object.freeze({
    1: "saw the {{role}} posting. sounds like you're gearing up for more commercial work.",
    2: 'saw you guys are running ads for commercial work.',
    3: 'with the new condo reserve rules, roofs are the first thing associations have to fund.',
    4: 'bigger buildings in denver have to put on a cool roof every time they reroof.',
    5: "after this year's storms in {{metro}}, property managers are getting bids lined up.",
    6: 'saw you guys do residential and commercial. this is for the commercial side.',
    7: 'came across you guys looking at commercial roofers in {{metro}}.',
  }),
});

const CR_COPY = Object.freeze({ current: 'v1', versions: Object.freeze({ v1: V1 }) });

function copyVersionText(copyVersion) {
  return Object.prototype.hasOwnProperty.call(CR_COPY.versions, copyVersion) ? CR_COPY.versions[copyVersion] : null;
}
function currentCopyVersion() { return CR_COPY.current; }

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
  const rule = text(vars.opener_rule);
  const condo = text(vars.condo_keyword);
  if (firstName && !FIRST_NAME.test(firstName)) return 'first_name is not a clean first name';
  // A single initial ("J.") is not a name: those leads use the "there" fallback (owner 2026-12-08).
  if (firstName && firstName.replace(/[^A-Za-z]/g, '').length < 2) return 'first_name is not a clean first name';
  // Letter-pair nicknames (TJ, J.J.) are allowed (owner 2026-12-08); a longer all-capitals name is not.
  if (firstName.replace(/[^A-Za-z]/g, '').length > 3 && firstName === firstName.toUpperCase()) return 'first_name is all capitals';
  if (metro !== METRO_FALLBACK && !METRO.test(metro)) return 'metro must be a lowercase city name or "your area"';
  if (`commercial work in ${metro}`.length > SUBJECT_MAX) return `subject would be longer than ${SUBJECT_MAX} characters`;
  if (!OPENER_RULES.includes(rule)) return 'unknown opener rule';
  if (rule === '1') { if (!ROLE.test(role)) return 'opener rule 1 needs a real lowercase role title'; } else if (role) return 'role is only for opener rule 1';
  if ((rule === '5' || rule === '7') && metro === METRO_FALLBACK) return `opener rule ${rule} needs a real metro`;
  if (rule === '3') { if (!CONDO_KEYWORDS.includes(condo)) return 'opener rule 3 needs the matched condo keyword'; } else if (condo) return 'condo_keyword is only for opener rule 3';
  return null;
}

const fill = (template, values) => template.replace(PLACEHOLDER, (whole, name) => (
  Object.prototype.hasOwnProperty.call(values, name) ? values[name] : whole));

/** Why an assembled email (before the footer) breaks the copy rules, or null. Pure. */
function crCopyProblem({ subject, body, step } = {}) {
  const all = `${text(subject)}\n${text(body)}`;
  if (/{{|}}/.test(all)) return 'unmerged placeholder';
  if (/\n\s*\n\s*\n/.test(text(body))) return 'double blank line';
  if (/\bhey\s*,/.test(text(body))) return 'empty greeting';
  if (Number(step) === 1 && (!text(subject) || text(subject).length > SUBJECT_MAX)) return 'Email 1 needs a subject of at most 45 characters';
  return null;
}

/**
 * One email of the sequence. Returns { subject, body } (subject on every step;
 * the agent threads Emails 2 and 3 as "Re: <subject>"). Throws when the
 * values cannot fill it. `appendFooter(body)` adds the compliance footer.
 */
function renderCommercialRoofingCopy({ copyVersion, step, vars = {}, appendFooter } = {}) {
  const copy = copyVersionText(copyVersion);
  if (!copy) throw new Error(`Commercial Roofing copy version ${copyVersion || '(blank)'} does not exist`);
  if (!STEPS.includes(Number(step))) throw new Error(`Commercial Roofing has no Email ${step}`);
  const problem = copyVarsProblem(vars);
  if (problem) throw new Error(`Commercial Roofing copy refused: ${problem}`);
  const values = {
    first_name: text(vars.first_name) || 'there',
    metro: text(vars.metro),
    role: text(vars.role),
  };
  let template = copy.emails[Number(step)];
  if (Number(step) === 1) {
    const rule = text(vars.opener_rule);
    template = rule === 'none' ? template.replace('{{opener}}\n\n', '') : template.replace('{{opener}}', copy.openers[rule]);
  }
  const subject = fill(copy.subject, values);
  const core = fill(template, values);
  const coreProblem = crCopyProblem({ subject, body: core, step });
  if (coreProblem) throw new Error(`Commercial Roofing Email ${step} refused: ${coreProblem}`);
  return { subject, body: typeof appendFooter === 'function' ? appendFooter(core) : core, core };
}

// Load-time check: only known placeholders, and each email ends with the signature.
for (const [version, copy] of Object.entries(CR_COPY.versions)) {
  for (const template of [copy.subject, ...Object.values(copy.emails), ...Object.values(copy.openers)]) {
    for (const [, name] of template.matchAll(PLACEHOLDER)) {
      if (!KNOWN_PLACEHOLDERS.has(name)) throw new Error(`Commercial Roofing copy ${version} has an unknown placeholder {{${name}}}`);
    }
  }
  for (const step of STEPS) if (!copy.emails[step].endsWith('\n\nDeins')) throw new Error(`Commercial Roofing copy ${version} Email ${step} must end with the signature`);
}

module.exports = {
  CR_COPY, STEPS, OPENER_RULES, METRO_FALLBACK, SUBJECT_MAX, CONDO_KEYWORDS,
  copyVersionText, currentCopyVersion, copyVarsProblem, crCopyProblem, renderCommercialRoofingCopy,
};
