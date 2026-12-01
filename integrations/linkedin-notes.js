'use strict';
/**
 * linkedin-notes.js: connection request notes. PURE.
 *
 * The copy lives in linkedin-note-variants.json (two or three variants). A lead
 * gets one variant, chosen from its id, so the split is even and the same lead
 * always gets the same variant; the variant and the rendered text are stored on
 * the lead's row when it is pushed.
 *
 * The rendered text goes to HeyReach as the lead's custom field `linkedin_note`.
 * In HeyReach a custom field is used in a step's text as {linkedin_note}, and
 * the step's fallback message is sent to a lead that has no value for it.
 *
 * Refusals, never a silent fix: placeholder copy cannot be sent; a note may not
 * mention pricing; a rendered note over 300 characters, or one whose lead has no
 * value for a placeholder it uses, is not sent and that lead is not pushed.
 */

const crypto = require('node:crypto');

const MAX_NOTE_CHARS = 300;
const NO_NOTE = 'no_note';
const PLACEHOLDERS = Object.freeze(['first_name', 'company']);
const PRICING = /[$€£]|\b(?:pric(?:e|es|ed|ing)|cost|costs|fee|fees|rate|rates|retainer|discount|free trial|per (?:meeting|month|hour|placement|hire))\b|\b\d+\s?(?:%|usd|dollars?|k\b)/i;

/** Why this text may not be a note, or ''. */
function noteProblem(text) {
  const value = String(text || '');
  if (!value.trim()) return 'the note is empty';
  if (value.length > MAX_NOTE_CHARS) return `the note is ${value.length} characters; the limit is ${MAX_NOTE_CHARS}`;
  if (PRICING.test(value)) return 'the note mentions pricing';
  if (/\{\{|\}\}/.test(value)) return 'the note has an unfilled placeholder';
  return '';
}

/** Validates the config file's shape. Throws on a file no note could be sent from. */
function validateNoteConfig(config) {
  const variants = Array.isArray(config && config.variants) ? config.variants : [];
  if (variants.length < 2 || variants.length > 3) throw new Error('linkedin notes: two or three variants are required');
  if (!/^[A-Za-z0-9_]+$/.test(String(config.customField || ''))) throw new Error('linkedin notes: customField may hold only letters, digits and underscores');
  const ids = new Set();
  for (const variant of variants) {
    if (!/^[a-z0-9_]{1,40}$/.test(String(variant.id || '')) || variant.id === NO_NOTE) throw new Error('linkedin notes: a variant id is invalid');
    if (ids.has(variant.id)) throw new Error(`linkedin notes: variant ${variant.id} is defined twice`);
    ids.add(variant.id);
    const text = String(variant.text || '');
    const used = [...text.matchAll(/\{\{\s*([a-z_]+)\s*\}\}/g)].map(match => match[1]);
    const unknown = used.filter(name => !PLACEHOLDERS.includes(name));
    if (unknown.length) throw new Error(`linkedin notes: variant ${variant.id} uses an unknown placeholder ${unknown[0]}`);
    const bare = text.replace(/\{\{\s*[a-z_]+\s*\}\}/g, '');
    if (!bare.trim() || bare.length > MAX_NOTE_CHARS) throw new Error(`linkedin notes: variant ${variant.id} is empty or longer than ${MAX_NOTE_CHARS} characters`);
    if (PRICING.test(bare)) throw new Error(`linkedin notes: variant ${variant.id} mentions pricing`);
  }
  return { placeholder: config.placeholder !== false, customField: config.customField, variants: variants.map(v => ({ id: v.id, text: String(v.text) })) };
}

let cached = null;
function loadNoteConfig() {
  if (!cached) cached = validateNoteConfig(require('./linkedin-note-variants.json'));
  return cached;
}

/** The variant a lead gets: stable for the lead, even across the variants. */
function assignVariant(leadId, variants) {
  const digest = crypto.createHash('sha256').update(`linkedin-note:${String(leadId)}`).digest();
  return variants[digest.readUInt32BE(0) % variants.length];
}

/**
 * The note for one lead. { variant, text } when a note is to be sent,
 * { variant: 'no_note', text: '' } when notes are off, or { problem } when a
 * note is required and cannot be produced (that lead is not pushed).
 */
function noteFor({ leadId, firstName, company }, { enabled, config = loadNoteConfig() } = {}) {
  if (!enabled) return { variant: NO_NOTE, text: '' };
  if (config.placeholder) return { problem: 'note_copy_is_placeholder' };
  const variant = assignVariant(leadId, config.variants);
  const values = { first_name: String(firstName || '').trim(), company: String(company || '').trim() };
  let missing = '';
  const text = variant.text.replace(/\{\{\s*([a-z_]+)\s*\}\}/g, (_match, name) => {
    if (!values[name]) missing = name;
    return values[name] || '';
  }).replace(/[ \t]+/g, ' ').trim();
  if (missing) return { problem: `note_needs_${missing}`, variant: variant.id };
  const problem = noteProblem(text);
  if (problem) return { problem: problem.includes('characters') ? 'note_too_long' : problem.includes('pricing') ? 'note_mentions_pricing' : 'note_invalid', variant: variant.id };
  return { variant: variant.id, text };
}

module.exports = { MAX_NOTE_CHARS, NO_NOTE, PLACEHOLDERS, noteProblem, validateNoteConfig, loadNoteConfig, assignVariant, noteFor };
