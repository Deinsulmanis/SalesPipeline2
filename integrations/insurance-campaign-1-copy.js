'use strict';

/**
 * Insurance Campaign 1 copy (owner brief 2026-11-29; final copy locked 2026-12-02).
 *
 * One slot per hook (the lead's final_hook):
 *   renewal_list_tx, renewal_list_or, renewal_list_trucking, renewal_list_ca,
 *   renewal_list_fl, hiring_growth
 *
 * Three slots hold the owner's final copy, version v1: renewal_list_tx,
 * renewal_list_or and hiring_growth. Three are still EMPTY (`null`):
 * renewal_list_trucking and renewal_list_ca wait on the FMCSA / CSLB data-source
 * research, and renewal_list_fl has no leads. Nothing can be rendered from an
 * empty slot, no variant can be assigned to it, and a lead waiting on it can
 * never be queued or sent (insurance-campaign.js insuranceSendBlock).
 *
 * Holding copy does not send anything. A lead also needs its variant assigned,
 * the owner's SEND_READY approval, and the campaign live; all three are still
 * off (docs/insurance-campaign-1.md).
 *
 * A filled slot is
 *   { current: 'v1', versions: { v1: { subject, emails: { 1, 2, 3 } } } }
 * `current` is the version a NEW assignment pins on the lead. A lead keeps the
 * version it was assigned for its whole sequence: a later version is added
 * beside it, never over it, and a version that sent is never edited or removed.
 *
 * Rules every filled slot must pass (checked when this module loads, so invalid
 * copy cannot ship, and again on every rendered email):
 *   - Email 1 contains the locked phrase "only get paid for the meetings we
 *     book" exactly once;
 *   - no en or em dash anywhere (subject or body);
 *   - no price (no currency amount, no "per meeting / lead / month" figure);
 *   - only the known placeholders, and none left unmerged;
 *   - the template carries no footer of its own: the ScaleLab compliance footer
 *     (company, mailing address, commercial notice, unsubscribe line and
 *     "Ref: SA-48271" as the final line) is appended at render and must end the
 *     body exactly once;
 *   - Email 1 has a subject without the Ref; Emails 2 and 3 keep the thread.
 *
 * Pure: no I/O, no model calls.
 */

const INSURANCE_C1_HOOKS = Object.freeze([
  'renewal_list_tx', 'renewal_list_or', 'renewal_list_trucking', 'renewal_list_ca', 'renewal_list_fl', 'hiring_growth',
]);
const LOCKED_PHRASE = 'only get paid for the meetings we book';
const REF = 'SA-48271';
const REF_LINE = `Ref: ${REF}`;
const STEPS = Object.freeze([1, 2, 3]);
const DASHES = /[‒–—―−]/;
// A currency amount, or a figure priced per unit. Words such as "paid" are not a price.
const PRICE = /[$€£]\s?\d|\b\d[\d,.]*\s?(?:usd|cad|dollars?|bucks)\b|\b\d[\d,.]*\s?(?:\/|per)\s?(?:meeting|lead|month|appointment|call)\b/i;
const PLACEHOLDER = /{{\s*(\w+)\s*}}/g;
const VARIABLE_LIMITS = Object.freeze({ first_name: 30, agency: 80, city: 50, state: 2 });
const VARIABLE_NAMES = Object.freeze(Object.keys(VARIABLE_LIMITS));
const UNSAFE = /[<>{}\[\]|\\`\u0000-\u001f\u007f]/;

// ── THE COPY ─────────────────────────────────────────────────────────────────
// The owner's wording, exactly as given on 2026-12-02. Changing a word is a new
// version beside v1 (a reviewed source change), never an edit of v1.

// renewal_list_tx and renewal_list_or are one text; only the state named in
// Email 1 differs.
const renewalList = stateName => ({
  current: 'v1',
  versions: {
    v1: {
      subject: 'your take on something I built',
      emails: {
        1: [
          `{{first_name}}, I just built a system that finds ${stateName} employers whose workers' comp policies are coming up for renewal, then books commercial agencies meetings with them ahead of the renewal date.`,
          'I reached out given your role at {{agency}}. You\'d know better than most whether this would actually help an agency in {{city}}.',
          'Would value your honest, blunt take. We only get paid for the meetings we book, so I\'m mostly trying to learn what agencies like yours would want from it.',
          'Deins',
        ].join('\n\n'),
        2: [
          '{{first_name}}, easier than describing it: I can send you a short sample of {{city}} employers with workers\' comp renewals coming up, so you can judge it yourself. Want me to send it?',
          'Deins',
        ].join('\n\n'),
        3: [
          '{{first_name}}, last note from me on this.',
          'If renewals aren\'t something {{agency}} goes after, even a quick "not for us" would help me a lot as I build this out.',
          'And if they are, the offer stands: I can send a short sample of {{city}} employers with renewals coming up, so you can judge it on real data.',
          'Deins',
        ].join('\n\n'),
      },
    },
  },
});

const HIRING_GROWTH = {
  current: 'v1',
  versions: {
    v1: {
      subject: 'quick opinion?',
      emails: {
        1: [
          '{{first_name}}, I just built a system that finds employers in {{state}} whose headcount and payroll are growing, the ones whose commercial coverage needs are changing, and books agencies meetings with them.',
          'I reached out given your role at {{agency}}. Curious whether something like this would be useful to you or just noise.',
          'Would value your blunt take. We only get paid for the meetings we book, so honest feedback from people who actually write these accounts is worth a lot to me right now.',
          'Deins',
        ].join('\n\n'),
        2: [
          '{{first_name}}, easier than describing it: I can send you a few employers in {{state}} that are hiring and growing right now, so you can judge it yourself. Want me to send them?',
          'Deins',
        ].join('\n\n'),
        3: [
          '{{first_name}}, last note from me on this.',
          'If growing employers aren\'t a fit for how {{agency}} finds new accounts, even a quick "not for us" would help me as I build this out.',
          'And if they are, happy to send over a few in {{state}} so you can see what I mean.',
          'Deins',
        ].join('\n\n'),
      },
    },
  },
};

const deepFreeze = value => {
  if (value && typeof value === 'object') { Object.values(value).forEach(deepFreeze); Object.freeze(value); }
  return value;
};

const SLOTS = deepFreeze({
  renewal_list_tx: renewalList('Texas'),
  renewal_list_or: renewalList('Oregon'),
  // Empty: waiting on the FMCSA (trucking) and CSLB (California) data-source research.
  renewal_list_trucking: null,
  renewal_list_ca: null,
  // Empty: no lead carries this hook.
  renewal_list_fl: null,
  hiring_growth: HIRING_GROWTH,
});

let slotsForTests = null;
const slots = () => slotsForTests || SLOTS;

const count = (text, needle) => String(text).split(needle).length - 1;

function textProblems(text, where) {
  const problems = [];
  if (typeof text !== 'string' || !text.trim()) return [`${where} is empty`];
  if (DASHES.test(text)) problems.push(`${where} contains an en or em dash`);
  if (PRICE.test(text)) problems.push(`${where} contains a price`);
  if (text.includes(REF)) problems.push(`${where} must not carry the campaign reference (the footer adds it)`);
  for (const match of text.matchAll(PLACEHOLDER)) {
    if (!VARIABLE_NAMES.includes(match[1])) problems.push(`${where} uses unknown placeholder ${match[1]}`);
  }
  if (/{{|}}/.test(text.replace(PLACEHOLDER, ''))) problems.push(`${where} has a malformed placeholder`);
  return problems;
}

/** Every reason a slot definition may not ship, [] when it is valid (or still empty). Pure. */
function slotProblems(hook, slot) {
  if (!INSURANCE_C1_HOOKS.includes(hook)) return [`unknown hook ${hook}`];
  if (slot === null || slot === undefined) return [];
  const problems = [];
  if (!slot || typeof slot !== 'object' || !slot.versions || typeof slot.versions !== 'object') return [`${hook}: slot must be { current, versions }`];
  if (!/^v\d+$/.test(String(slot.current || '')) || !slot.versions[slot.current]) problems.push(`${hook}: current version is missing`);
  for (const [version, copy] of Object.entries(slot.versions)) {
    const at = `${hook} ${version}`;
    if (!/^v\d+$/.test(version)) { problems.push(`${at}: version id must be v<number>`); continue; }
    problems.push(...textProblems(copy?.subject, `${at} subject`));
    if (/\n/.test(String(copy?.subject || ''))) problems.push(`${at} subject must be one line`);
    for (const step of STEPS) problems.push(...textProblems(copy?.emails?.[step], `${at} Email ${step}`));
    const lockCount = count(copy?.emails?.[1] || '', LOCKED_PHRASE);
    if (lockCount !== 1) problems.push(`${at} Email 1 must contain "${LOCKED_PHRASE}" exactly once (found ${lockCount})`);
  }
  return problems;
}

for (const hook of INSURANCE_C1_HOOKS) {
  const problems = slotProblems(hook, SLOTS[hook]);
  if (problems.length) throw new Error(`Insurance Campaign 1 copy is invalid: ${problems.join('; ')}`);
}

/** Tests only: model filled slots (validated like source copy); null restores the empty shell. */
function setInsuranceCopyForTests(value) {
  if (value === null) { slotsForTests = null; return; }
  const next = Object.fromEntries(INSURANCE_C1_HOOKS.map(hook => [hook, value[hook] || null]));
  for (const hook of INSURANCE_C1_HOOKS) {
    const problems = slotProblems(hook, next[hook]);
    if (problems.length) throw new Error(`Insurance Campaign 1 copy is invalid: ${problems.join('; ')}`);
  }
  slotsForTests = Object.freeze(next);
}

const isInsuranceHook = value => INSURANCE_C1_HOOKS.includes(String(value || ''));

/** The version a new assignment of `hook` pins, or '' while the slot is empty. */
function currentCopyVersion(hook) {
  const slot = isInsuranceHook(hook) ? slots()[hook] : null;
  return slot ? slot.current : '';
}

/** The copy of one slot version, or null (empty slot, unknown hook or version). */
function slotCopy(hook, copyVersion) {
  const slot = isInsuranceHook(hook) ? slots()[hook] : null;
  return (slot && slot.versions[String(copyVersion || '')]) || null;
}

const hookHasCopy = hook => Boolean(currentCopyVersion(hook));
const filledHooks = () => INSURANCE_C1_HOOKS.filter(hookHasCopy);

/** Why a variable value cannot be merged, or null. Pure. */
function variableProblem(name, value) {
  if (!VARIABLE_NAMES.includes(name)) return `unknown variable ${name}`;
  if (typeof value !== 'string') return `${name} is missing`;
  const text = value.trim();
  if (!text) return `${name} is blank`;
  if (text !== value || /\s{2,}/.test(text)) return `${name} has stray whitespace`;
  if (UNSAFE.test(text) || DASHES.test(text)) return `${name} contains an unsafe character`;
  if (/\b(?:undefined|null|n\/a|unknown|test)\b/i.test(text)) return `${name} is a placeholder`;
  if (text.length > VARIABLE_LIMITS[name]) return `${name} is longer than ${VARIABLE_LIMITS[name]} characters`;
  if (name === 'first_name' && !/^[A-Za-z][A-Za-z'.]+(?:[ -][A-Za-z][A-Za-z'.]*)?$/.test(text)) return 'first_name is not a plain first name';
  if (name === 'state' && !/^[A-Z]{2}$/.test(text)) return 'state is not a two-letter code';
  return null;
}

function merge(template, vars) {
  return template.replace(PLACEHOLDER, (_, name) => {
    const problem = variableProblem(name, vars[name]);
    if (problem) throw new Error(`Insurance Campaign 1 variable refused: ${problem}`);
    return vars[name];
  });
}

const escapeHtml = text => String(text).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/**
 * One Insurance Campaign 1 touch from the lead's assigned variant and pinned
 * copy version. Throws when the slot is empty or the version is gone: nothing
 * falls back to another variant, version or campaign.
 */
function renderInsuranceCopy({ variant, copyVersion, step, vars = {}, appendFooter } = {}) {
  if (!isInsuranceHook(variant)) throw new Error('Insurance Campaign 1 lead has no assigned copy variant');
  if (!STEPS.includes(step)) throw new Error('Invalid Insurance Campaign 1 sequence step');
  if (typeof appendFooter !== 'function') throw new Error('Insurance Campaign 1 render needs the compliance footer');
  const copy = slotCopy(variant, copyVersion);
  if (!copy) {
    throw new Error(hookHasCopy(variant)
      ? `Insurance Campaign 1 has no copy version ${copyVersion || '(blank)'} for ${variant}`
      : `Insurance Campaign 1 has no copy for ${variant} yet`);
  }
  const text = merge(copy.emails[step], vars);
  const subject = merge(copy.subject, vars);
  const body = appendFooter(text);
  const problem = insuranceCopyProblem({ subject: step === 1 ? subject : '', body, step });
  if (problem) throw new Error(`Insurance Campaign 1 Email ${step} refused: ${problem}`);
  const html = escapeHtml(body).split('\n\n').map(p => `<p>${p.replace(/\n/g, '<br>')}</p>`).join('\n');
  return { subject, body, html, copy: text, copyVersion: String(copyVersion), variant };
}

/** Why an assembled email breaks the copy rules, or null. Applies to every render and every send. Pure. */
function insuranceCopyProblem({ subject = '', body = '', step } = {}) {
  const text = String(body || '');
  if (!STEPS.includes(step)) return 'invalid sequence step';
  if (!text.trim()) return 'body is empty';
  if (/{{|}}/.test(text) || /{{|}}/.test(String(subject))) return 'an unmerged placeholder remains';
  if (DASHES.test(text) || DASHES.test(String(subject))) return 'copy contains an en or em dash';
  if (PRICE.test(text) || PRICE.test(String(subject))) return 'copy contains a price';
  if (String(subject).includes(REF)) return 'subject must not contain the campaign reference';
  if (step === 1 && !String(subject).trim()) return 'Email 1 needs its subject';
  if (step !== 1 && String(subject).trim()) return 'a follow-up keeps the original thread subject';
  const lockCount = count(text, LOCKED_PHRASE);
  if (step === 1 && lockCount !== 1) return `Email 1 must contain "${LOCKED_PHRASE}" exactly once`;
  if (count(text, REF_LINE) !== 1 || count(text, REF) !== 1) return `body must contain ${REF_LINE} exactly once`;
  if (!text.trim().endsWith(REF_LINE)) return `${REF_LINE} must be the final line`;
  return null;
}

module.exports = {
  INSURANCE_C1_HOOKS, LOCKED_PHRASE, REF_LINE, VARIABLE_NAMES,
  isInsuranceHook, slotProblems, currentCopyVersion, slotCopy, hookHasCopy, filledHooks,
  variableProblem, renderInsuranceCopy, insuranceCopyProblem, setInsuranceCopyForTests,
};
