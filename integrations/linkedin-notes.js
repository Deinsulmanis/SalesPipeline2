'use strict';
/**
 * linkedin-notes.js: connection request notes. PURE.
 *
 * The copy lives in linkedin-note-variants.json: two (or three) variants per
 * arm. A lead gets one of its arm's variants, chosen from its id, so the split
 * is even and the same lead always gets the same variant. The variables
 * {first_name} and {company} are filled in here, per lead; the variant and the
 * rendered text are stored on the lead's row when it is pushed.
 *
 * The rendered text goes to HeyReach as the lead's custom field `linkedin_note`.
 * In HeyReach a custom field is used in a step's text as {linkedin_note}, and
 * the step's fallback message is sent to a lead that has no value for it.
 *
 * Fail closed, never a silent fix: a rendered note over 280 characters, or one
 * with a variable left unfilled, is not sent and that lead is not pushed. The
 * same goes for a note that mentions pricing and for copy marked as placeholder.
 */

const crypto = require('node:crypto');

const MAX_NOTE_CHARS = 280;
const NO_NOTE = 'no_note';
const ARMS = Object.freeze(['side_by_side', 're_engage']);
const VARIABLES = Object.freeze(['first_name', 'company']);
const VARIABLE = /\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}/g;
const ANY_BRACE = /[{}]/;
const PRICING = /[$€£]|\b(?:pric(?:e|es|ed|ing)|cost|costs|fee|fees|rate|rates|retainer|discount|free trial|per (?:meeting|month|hour|placement|hire))\b|\b\d+\s?(?:%|usd|dollars?|k\b)/i;

/** Why this rendered text may not be a note, or ''. */
function noteProblem(text) {
  const value = String(text || '');
  if (!value.trim()) return 'the note is empty';
  if (ANY_BRACE.test(value)) return 'the note has an unfilled variable';
  if (value.length > MAX_NOTE_CHARS) return `the note is ${value.length} characters; the limit is ${MAX_NOTE_CHARS}`;
  if (PRICING.test(value)) return 'the note mentions pricing';
  return '';
}

/** Validates the config file's shape. Throws on a file no note could be sent from. */
function validateNoteConfig(config) {
  if (!/^[A-Za-z0-9_]+$/.test(String((config && config.customField) || ''))) throw new Error('linkedin notes: customField may hold only letters, digits and underscores');
  const ids = new Set();
  const variants = {};
  for (const arm of ARMS) {
    const list = Array.isArray(config.variants && config.variants[arm]) ? config.variants[arm] : [];
    if (list.length < 2 || list.length > 3) throw new Error(`linkedin notes: ${arm} needs two or three variants`);
    variants[arm] = list.map(variant => {
      const id = String(variant.id || '');
      if (!/^[A-Za-z0-9_]{1,40}$/.test(id) || id === NO_NOTE) throw new Error('linkedin notes: a variant id is invalid');
      if (ids.has(id)) throw new Error(`linkedin notes: variant ${id} is defined twice`);
      ids.add(id);
      const text = String(variant.text || '');
      const unknown = [...text.matchAll(VARIABLE)].map(match => match[1]).filter(name => !VARIABLES.includes(name));
      if (unknown.length) throw new Error(`linkedin notes: variant ${id} uses an unknown variable {${unknown[0]}}`);
      const bare = text.replace(VARIABLE, '');
      if (ANY_BRACE.test(bare)) throw new Error(`linkedin notes: variant ${id} has a stray brace`);
      if (!bare.trim() || bare.length > MAX_NOTE_CHARS) throw new Error(`linkedin notes: variant ${id} is empty or longer than ${MAX_NOTE_CHARS} characters`);
      if (PRICING.test(bare)) throw new Error(`linkedin notes: variant ${id} mentions pricing`);
      return { id, text };
    });
  }
  return { placeholder: config.placeholder === true, customField: config.customField, variants };
}

let cached = null;
function loadNoteConfig() {
  if (!cached) cached = validateNoteConfig(require('./linkedin-note-variants.json'));
  return cached;
}

/** The variant a lead gets: stable for the lead, even across its arm's variants. */
function assignVariant(leadId, variants) {
  const digest = crypto.createHash('sha256').update(`linkedin-note:${String(leadId)}`).digest();
  return variants[digest.readUInt32BE(0) % variants.length];
}

/**
 * The first name a note may greet: the first word of the contact name after any
 * title, when it is a real name. An initial ("J."), a role or an address is not,
 * and gives '': the note then has an unfilled variable and is not sent.
 */
function noteFirstName(contactName) {
  const words = String(contactName || '').trim().split(/\s+/).filter(Boolean);
  while (words.length && /^(?:dr|mr|mrs|ms|miss|prof)\.?$/i.test(words[0])) words.shift();
  const first = words[0] || '';
  return /^\p{L}[\p{L}'’-]+$/u.test(first) ? first : '';
}

/**
 * The company name as the email copy writes it: cut at a "|" or a spaced
 * dash or dot ("Acme Staffing | Home", "Acme - Staffing Agency"), nothing else.
 */
function noteCompany(company) {
  const raw = String(company || '').replace(/\s+/g, ' ').trim();
  let cut = raw.length;
  for (const separator of ['|', ' - ', ' • ', ' · ', ' – ', ' — ']) {
    const index = raw.indexOf(separator);
    if (index !== -1) cut = Math.min(cut, index);
  }
  return raw.slice(0, cut).trim() || raw;
}

/**
 * The note for one lead. { variant, text } when a note is to be sent,
 * { variant: 'no_note', text: '' } when notes are off, or { problem } when a
 * note is required and cannot be produced (that lead is not pushed).
 */
function noteFor({ leadId, arm, contactName, company }, { enabled, config = loadNoteConfig() } = {}) {
  if (!enabled) return { variant: NO_NOTE, text: '' };
  if (config.placeholder) return { problem: 'note_copy_is_placeholder' };
  const variants = config.variants[arm];
  if (!variants || !variants.length) return { problem: 'note_no_variant_for_arm' };
  const variant = assignVariant(leadId, variants);
  // A value is plain text: a brace inside a name would read as a variable later, so it is dropped.
  const plain = value => String(value || '').replace(/[{}]/g, '').replace(/\s+/g, ' ').trim();
  const values = { first_name: plain(noteFirstName(contactName)), company: plain(noteCompany(company)) };
  let unfilled = '';
  const text = variant.text.replace(VARIABLE, (whole, name) => {
    if (values[name]) return values[name];
    unfilled = unfilled || name;
    return whole;
  }).replace(/[ \t]+/g, ' ').trim();
  if (unfilled) return { problem: `note_unfilled_${unfilled}`, variant: variant.id };
  const problem = noteProblem(text);
  if (problem) {
    return { problem: problem.includes('characters') ? 'note_too_long' : problem.includes('pricing') ? 'note_mentions_pricing'
      : problem.includes('unfilled') ? 'note_unfilled_variable' : 'note_invalid', variant: variant.id };
  }
  return { variant: variant.id, text };
}

module.exports = { MAX_NOTE_CHARS, NO_NOTE, VARIABLES, noteProblem, validateNoteConfig, loadNoteConfig, assignVariant, noteFirstName, noteCompany, noteFor };
