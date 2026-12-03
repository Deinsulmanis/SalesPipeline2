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

// ── MERGE RULES ──────────────────────────────────────────────────────────────
// How a lead's stored value becomes the words in the email (owner decision
// 2026-12-02, after the first render check of the real list). The copy text is
// not touched: these rules only prepare the value that fills a placeholder.
//
//   first_name  spacing collapsed; a trailing initial dropped ("William C." ->
//               "William"); a name typed all in lower case or all in capitals
//               is given a capital letter ("john", "RONNY").
//   agency      spacing collapsed; a name typed all in capitals is given proper
//               case, keeping short letter groups and legal forms ("ABT", "LLC");
//               "Llc" / "Pllc" / "Llp" are written in capitals.
//   city        spacing collapsed. A value that is not a city name (an address
//               fragment, a state, a repeated word) is refused, never guessed.
//   state       the two-letter code is printed as the state's name ("OK" ->
//               "Oklahoma"): "employers in OK" reads as a word.
//
// A value that ends in a period and sits before the sentence's own period
// prints one period, not two ("... at Ashland Insurance, Inc. You'd know").
//
// These rules belong to the copy as much as its words do. Once a version has
// sent, change them only with a new copy version, so a follow-up never reads
// differently from the email it follows.

const STATE_NAMES = Object.freeze({
  AL: 'Alabama', AK: 'Alaska', AZ: 'Arizona', AR: 'Arkansas', CA: 'California', CO: 'Colorado', CT: 'Connecticut',
  DE: 'Delaware', DC: 'Washington DC', FL: 'Florida', GA: 'Georgia', HI: 'Hawaii', ID: 'Idaho', IL: 'Illinois',
  IN: 'Indiana', IA: 'Iowa', KS: 'Kansas', KY: 'Kentucky', LA: 'Louisiana', ME: 'Maine', MD: 'Maryland',
  MA: 'Massachusetts', MI: 'Michigan', MN: 'Minnesota', MS: 'Mississippi', MO: 'Missouri', MT: 'Montana',
  NE: 'Nebraska', NV: 'Nevada', NH: 'New Hampshire', NJ: 'New Jersey', NM: 'New Mexico', NY: 'New York',
  NC: 'North Carolina', ND: 'North Dakota', OH: 'Ohio', OK: 'Oklahoma', OR: 'Oregon', PA: 'Pennsylvania',
  RI: 'Rhode Island', SC: 'South Carolina', SD: 'South Dakota', TN: 'Tennessee', TX: 'Texas', UT: 'Utah',
  VT: 'Vermont', VA: 'Virginia', WA: 'Washington', WV: 'West Virginia', WI: 'Wisconsin', WY: 'Wyoming',
});
// A hook whose copy is about one state's employers is only for a lead in that state.
const HOOK_STATE = Object.freeze({ renewal_list_tx: 'TX', renewal_list_or: 'OR' });

const collapse = value => String(value).replace(/\s+/g, ' ').trim();
const hasLower = value => /[a-z]/.test(value);
const hasUpper = value => /[A-Z]/.test(value);
const capitalised = word => (/^mc[a-z]{3,}$/i.test(word)
  ? `Mc${word[2].toUpperCase()}${word.slice(3).toLowerCase()}`
  : `${word[0].toUpperCase()}${word.slice(1).toLowerCase()}`);

// Words of three letters or fewer that are words, not initials, in an agency name.
const SHORT_WORDS = new Set(['a', 'an', 'and', 'the', 'of', 'for', 'in', 'on', 'at', 'by', 'to', 'all', 'any', 'one', 'two',
  'new', 'old', 'big', 'top', 'pro', 'key', 'sun', 'sky', 'sea', 'bay', 'oak', 'elm', 'red', 'tri', 'mid', 'joe', 'jim', 'tom',
  'bob', 'ray', 'lee', 'kim', 'dan', 'don', 'ron', 'ken', 'ben', 'sam', 'max', 'jay', 'guy', 'van', 'von', 'del', 'la', 'las',
  'los', 'el', 'san', 'de', 'st', 'mt', 'ft', 'tax', 'car', 'age', 'ace', 'art', 'bee', 'day', 'sol', 'rio', 'air', 'law']);
const LEGAL_FORMS = Object.freeze({ inc: 'Inc', co: 'Co', ltd: 'Ltd', corp: 'Corp', llc: 'LLC', pllc: 'PLLC', llp: 'LLP', lp: 'LP', dba: 'DBA' });

/** Proper case for an agency name that was typed all in capitals. Pure. */
function properCaseAgency(name) {
  return name.replace(/[A-Z]+/g, (word, offset) => {
    const lower = word.toLowerCase();
    // A single letter is an initial ("JOE W. SMITH", "O'BRIEN"), or the "s" of a possessive ("JOE'S").
    if (word.length === 1) return name[offset - 1] === "'" && word === 'S' ? 's' : word;
    if (LEGAL_FORMS[lower]) return LEGAL_FORMS[lower];
    // Letter groups written with periods ("L.L.P.") never get here: each letter is one word.
    if (word.length <= 3 && !SHORT_WORDS.has(lower)) return word; // "ABT", "GTX": initials stay
    if (!/[aeiouy]/i.test(word)) return word;                     // "TWFG": no vowel, initials
    if (word.length <= 3 && offset > 0 && ['and', 'of', 'the', 'for', 'in', 'on', 'at', 'by', 'to', 'de', 'del', 'la', 'las', 'los', 'el'].includes(lower)) return lower;
    return capitalised(word);
  });
}

// ── Agency name tails ────────────────────────────────────────────────────────
// A partner, division or tagline tail is not part of the name a reader knows
// the agency by: the email prints the name before it. The stored value is not
// changed, and a name with no recognised tail prints as it is stored.
const LEGAL_FORM = '(?:inc|incorporated|llc|pllc|llp|lp|ltd|corp|corporation)';
const LEGAL_END = new RegExp(`\\b${LEGAL_FORM}\\.?$`, 'i');
const NAME_WORDS = /[A-Za-z0-9][\w'.]*/g;
// Each mark matches from the first character that is not printed.
const TAIL_MARKS = Object.freeze([
  /\s*[™®©℠]/,                                                                     // "Fixture One™ Insurance"
  // "a division of", "Div of", "a proud member of", "a wholly owned subsidiary of"
  /,?\s+(?:an?\s+(?:(?:proud|independent|wholly|owned|wholly-owned)\s+){0,2})?(?:div(?:ision)?\.?|subsidiary|affiliate|member)\s+of\b/i,
  /,?\s+(?:powered|backed)\s+by\b/i,                                               // "powered by"
  // "an Integra Partner", "a Hub company", at the end of the name. Without a
  // comma the article must be in lower case: "John A Fixture Company" is a name.
  /,\s*an?\s+(?:[\w&.'-]+\s+){1,4}(?:partner|company|affiliate|member)\.?$/i,
  /\s+an?\s+(?:[\w&.'-]+\s+){1,4}(?:[Pp]artner|[Cc]ompany|[Aa]ffiliate|[Mm]ember)\.?$/,
  // Words after a legal form and a comma: "Fixture, Inc., independent agency".
  new RegExp(`(?<=\\b${LEGAL_FORM}\\.?),\\s*(?!${LEGAL_FORM}\\b)(?=\\S)`, 'i'),
]);
// A hyphen with a space on either side, or a spaced slash, and a tagline after it.
const TAIL_SEPARATOR = /\s+[-/]\s+|\s+-(?=\S)|(?<=\S)-\s+/g;

/** An agency name without its partner, division or tagline tail. Pure. */
function withoutNameTail(name) {
  const cuts = [];
  for (const mark of TAIL_MARKS) {
    const found = mark.exec(name);
    if (found && found.index > 0) cuts.push(found.index);
  }
  // "Jordan - Fixture & Associates, Inc" is one name: a single word before the
  // separator is half of a double-barrelled name, and a legal form closes the
  // name it belongs to.
  for (const found of name.matchAll(TAIL_SEPARATOR)) {
    const head = name.slice(0, found.index);
    const tail = name.slice(found.index + found[0].length);
    if ((head.match(NAME_WORDS) || []).length >= 2 && tail && !LEGAL_END.test(tail)) { cuts.push(found.index); break; }
  }
  if (!cuts.length) return name;
  const head = name.slice(0, Math.min(...cuts)).replace(/[\s,;:/-]+$/, '');
  return (head.match(NAME_WORDS) || []).length ? head : name;
}

// A city value that is an address fragment or not a place: refused, never repaired.
const STREET_WORDS = /\b(?:suite|ste|avenue|ave|street|drive|dr|road|rd|blvd|boulevard|hwy|highway|floor|unit|box|lane|ln|pkwy|parkway)\b/i;
// "St" is a street after another word ("S. Main St Keller") or glued to the
// next ("St.Katy"); at the start it is a saint only for the towns the Texas and
// Oregon copy can meet.
const SAINT_TOWNS = /^st\.? (?:helens|paul|hedwig|jo)$/i;
function cityProblem(city) {
  if (/[\d#]/.test(city) || STREET_WORDS.test(city)) return 'city is not a city name';
  if (/\bst\b/i.test(city) && !SAINT_TOWNS.test(city)) return 'city is not a city name';
  const words = city.toLowerCase().split(' ');
  if (new Set(words).size < words.length) return 'city is not a city name';
  if (Object.values(STATE_NAMES).some(state => state.toLowerCase() === city.toLowerCase()) || /^[A-Z]{2}$/.test(city)) return 'city is not a city name';
  return null;
}

/**
 * The words a stored value becomes in the email: { value } or { problem }.
 * Nothing is invented: a value that cannot be used is refused. Pure.
 */
function mergeValue(name, raw) {
  if (!VARIABLE_NAMES.includes(name)) return { problem: `unknown variable ${name}` };
  if (typeof raw !== 'string') return { problem: `${name} is missing` };
  let text = collapse(raw);
  if (!text) return { problem: `${name} is blank` };
  if (UNSAFE.test(text) || DASHES.test(text)) return { problem: `${name} contains an unsafe character` };
  if (/\b(?:undefined|null|n\/a|unknown|test)\b/i.test(text)) return { problem: `${name} is a placeholder` };
  // The limit is on what the email prints: an agency name is measured without its tail.
  if (name === 'agency') text = withoutNameTail(text);
  if (text.length > VARIABLE_LIMITS[name]) return { problem: `${name} is longer than ${VARIABLE_LIMITS[name]} characters` };
  if (name === 'first_name') {
    const initial = /^(.{2,}?) [A-Za-z]\.?$/.exec(text);
    if (initial) text = initial[1];
    if (!/^[A-Za-z][A-Za-z'.]+(?:[ -][A-Za-z][A-Za-z'.]*)?$/.test(text)) return { problem: 'first_name is not a plain first name' };
    const oneCase = !text.includes('.') && text.length > 2 && (!hasLower(text) || !hasUpper(text));
    if (oneCase) text = text.replace(/[A-Za-z']+/g, capitalised);
  }
  if (name === 'agency') {
    if (!hasLower(text) && /[A-Z]{2}/.test(text)) text = properCaseAgency(text);
    text = text.replace(/\b(?:Llc|Pllc|Llp)\b/g, word => word.toUpperCase());
  }
  if (name === 'city') {
    const problem = cityProblem(text);
    if (problem) return { problem };
  }
  if (name === 'state') {
    if (!/^[A-Z]{2}$/.test(text)) return { problem: 'state is not a two-letter code' };
    if (!STATE_NAMES[text]) return { problem: 'state is not a US state' };
    text = STATE_NAMES[text];
  }
  return { value: text };
}

/** Why a variable value cannot be merged, or null. Pure. */
function variableProblem(name, value) {
  return mergeValue(name, value).problem || null;
}

function merge(template, vars) {
  return template.replace(/{{\s*(\w+)\s*}}(\.?)/g, (_, name, period) => {
    const merged = mergeValue(name, vars[name]);
    if (merged.problem) throw new Error(`Insurance Campaign 1 variable refused: ${merged.problem}`);
    // "Inc." before the sentence's own period: one period.
    return merged.value.endsWith('.') && period ? merged.value : `${merged.value}${period}`;
  });
}

/** Why this hook's copy is not for this lead, or null: a one-state hook needs a lead in that state. Pure. */
function hookFitProblem(variant, vars = {}) {
  const state = HOOK_STATE[variant];
  if (!state) return null;
  return collapse(vars.state || '') === state ? null : `lead is not in ${STATE_NAMES[state]}`;
}

/**
 * Why a lead's values cannot fill a variant's copy, or null when the subject
 * and all three emails merge. The same checks the render makes, without the
 * footer. Pure.
 */
function insuranceCopyRenderProblem({ variant, copyVersion, vars = {} } = {}) {
  if (!isInsuranceHook(variant)) return 'no copy variant';
  const copy = slotCopy(variant, copyVersion);
  if (!copy) return `no copy for ${variant} ${copyVersion || ''}`.trim();
  const fit = hookFitProblem(variant, vars);
  if (fit) return fit;
  try {
    merge(copy.subject, vars);
    for (const step of STEPS) merge(copy.emails[step], vars);
  } catch (error) {
    return String(error.message).replace(/^Insurance Campaign 1 variable refused: /, '');
  }
  return null;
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
  const fit = hookFitProblem(variant, vars);
  if (fit) throw new Error(`Insurance Campaign 1 Email ${step} refused: ${fit}`);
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
  variableProblem, mergeValue, withoutNameTail, hookFitProblem, insuranceCopyRenderProblem, STATE_NAMES, HOOK_STATE,
  renderInsuranceCopy, insuranceCopyProblem, setInsuranceCopyForTests,
};
