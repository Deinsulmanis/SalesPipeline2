'use strict';
/**
 * linkedin-list.js: reading a reviewed LinkedIn list and deciding which of its
 * rows may enter LinkedIn outreach. PURE. ScaleLab only.
 *
 * The list is a CSV kept in git-ignored runs-private/. It needs a LinkedIn URL
 * column, an email or lead_id column, and an arm column (side_by_side or
 * re_engage); score, title, name and company columns are optional.
 *
 * A row is queued only when it has a LinkedIn member profile URL, appears once,
 * names a known ScaleLab lead, has a valid arm, is not already in LinkedIn
 * outreach, is not in HOLD Company Test, Insurance Campaign 1, Commercial Roofing or the Security Firms Campaign, and email
 * shows no reply, opt-out, bounce, booking or hold for it. Everything else is
 * skipped with its reason. Loading queues leads; it never pushes anyone.
 */

const { profileKey, profileUrlFromKey, normalizeEmail } = require('./heyreach-events');
const { scaleLabOwner } = require('./scalelab-response-classification');
const { emailStop, excludedCampaign } = require('./linkedin-outreach');
const { ARMS } = require('./linkedin-config');

const MAX_ROWS = 5000;
const SKIP = Object.freeze({ NO_LINKEDIN_URL: 'no_linkedin_url', DUPLICATE: 'duplicate_in_file', UNKNOWN_LEAD: 'unknown_lead',
  BAD_ARM: 'bad_arm', ALREADY_LOADED: 'already_loaded' });

// Header names a list may use, normalised to lowercase letters and digits.
const COLUMN_ALIASES = Object.freeze({
  linkedinUrl: ['linkedinurl', 'linkedin', 'linkedinprofile', 'linkedinprofileurl', 'profileurl', 'personlinkedinurl', 'linkedinlink', 'liurl'],
  firstName: ['firstname', 'first', 'givenname'],
  lastName: ['lastname', 'last', 'surname', 'familyname'],
  fullName: ['name', 'fullname', 'contactname', 'contact'],
  company: ['company', 'companyname', 'organization', 'organisation', 'account', 'agency'],
  email: ['email', 'emailaddress', 'workemail', 'contactemail'],
  leadId: ['leadid', 'id', 'crmid', 'coldemailid'],
  arm: ['arm', 'linkedinarm', 'segment', 'track'],
  score: ['score', 'linkedinscore', 'leadscore', 'priorityscore'],
  title: ['title', 'jobtitle', 'position', 'role'],
});
const ARM_ALIASES = Object.freeze({ side_by_side: 'side_by_side', sidebyside: 'side_by_side', a: 'side_by_side', arm_a: 'side_by_side',
  re_engage: 're_engage', reengage: 're_engage', re_engagement: 're_engage', reengagement: 're_engage', b: 're_engage', arm_b: 're_engage' });

/** 'Side-by-side', 'A', 're engage' ... -> the arm's name, or '' when it is neither. */
function normalizeArm(value) {
  const key = String(value || '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
  return ARM_ALIASES[key] || ARM_ALIASES[key.replace(/_/g, '')] || '';
}

/** RFC 4180 CSV: quoted fields, doubled quotes, commas and newlines inside quotes, CRLF, a leading BOM. */
function parseCsv(text) {
  const source = String(text || '').replace(/^﻿/, '');
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < source.length; i += 1) {
    const char = source[i];
    if (quoted) {
      if (char === '"') { if (source[i + 1] === '"') { field += '"'; i += 1; } else quoted = false; }
      else field += char;
    } else if (char === '"') quoted = true;
    else if (char === ',') { row.push(field); field = ''; }
    else if (char === '\n' || char === '\r') {
      if (char === '\r' && source[i + 1] === '\n') i += 1;
      row.push(field); field = '';
      if (row.some(value => value.trim() !== '')) rows.push(row);
      row = [];
    } else field += char;
  }
  row.push(field);
  if (row.some(value => value.trim() !== '')) rows.push(row);
  return rows;
}

/** CSV text -> [{ line, linkedinUrl, firstName, lastName, company, email, leadId, arm, score, title }]. Throws on an unusable header. */
function rowsFromCsv(text) {
  const table = parseCsv(text);
  if (!table.length) throw new Error('the list is empty');
  const header = table[0].map(name => String(name || '').toLowerCase().replace(/[^a-z0-9]/g, ''));
  const column = {};
  for (const [field, aliases] of Object.entries(COLUMN_ALIASES)) {
    const index = header.findIndex(name => aliases.includes(name));
    if (index !== -1) column[field] = index;
  }
  if (column.linkedinUrl === undefined) throw new Error('the list has no LinkedIn URL column (expected a header such as linkedin_url)');
  if (column.email === undefined && column.leadId === undefined) throw new Error('the list needs an email or lead_id column to match leads');
  const cell = (row, field) => (column[field] === undefined ? '' : String(row[column[field]] || '').trim());
  return table.slice(1).map((row, index) => {
    let firstName = cell(row, 'firstName');
    let lastName = cell(row, 'lastName');
    const fullName = cell(row, 'fullName');
    if (!firstName && fullName) { const [first, ...rest] = fullName.split(/\s+/); firstName = first; if (!lastName) lastName = rest.join(' '); }
    return { line: index + 2, linkedinUrl: cell(row, 'linkedinUrl'), firstName, lastName, company: cell(row, 'company'),
      email: normalizeEmail(cell(row, 'email')), leadId: cell(row, 'leadId'), arm: cell(row, 'arm'), score: cell(row, 'score'), title: cell(row, 'title') };
  });
}

/**
 * Which rows of a list are queued. rows: rowsFromCsv output. leads: the
 * canonical corpus. existing: [{ lead_id, profile_key }] already in
 * linkedin_outreach. defaultArm applies to a row with no arm of its own.
 */
function planLoad({ rows, leads, suppressedEmails, existing = [], defaultArm = '', batch = '', now = Date.now() }) {
  if (!(suppressedEmails instanceof Set)) throw new Error('the Suppression list is required to load a list');
  if (rows.length > MAX_ROWS) throw new Error(`a list may hold at most ${MAX_ROWS} rows`);
  const byId = new Map();
  const byEmail = new Map();
  for (const lead of leads) {
    if (lead.id) byId.set(String(lead.id), lead);
    const email = normalizeEmail(lead.email);
    // Only ScaleLab's lead answers for an address; another client's row never does.
    if (email && scaleLabOwner(lead) && !byEmail.has(email)) byEmail.set(email, lead);
  }
  const loadedLeads = new Set(existing.map(item => String(item.lead_id)));
  const loadedProfiles = new Set(existing.map(item => String(item.profile_key)));
  const seenProfiles = new Set();
  const seenLeads = new Set();
  const load = [];
  const skipped = [];
  const skip = (row, reason) => skipped.push({ line: row.line, reason });
  for (const row of rows) {
    const key = profileKey(row.linkedinUrl);
    if (!key) { skip(row, SKIP.NO_LINKEDIN_URL); continue; }
    const lead = (row.leadId && byId.get(String(row.leadId))) || (row.email && byEmail.get(normalizeEmail(row.email))) || null;
    if (!lead) { skip(row, SKIP.UNKNOWN_LEAD); continue; }
    if (seenProfiles.has(key) || seenLeads.has(String(lead.id))) { skip(row, SKIP.DUPLICATE); continue; }
    seenProfiles.add(key); seenLeads.add(String(lead.id));
    if (loadedLeads.has(String(lead.id)) || loadedProfiles.has(key)) { skip(row, SKIP.ALREADY_LOADED); continue; }
    const arm = normalizeArm(row.arm) || (String(row.arm || '').trim() ? '' : normalizeArm(defaultArm));
    if (!ARMS.includes(arm)) { skip(row, SKIP.BAD_ARM); continue; }
    // The address in the file is checked too: it may differ from the lead's.
    const stop = (row.email && suppressedEmails.has(normalizeEmail(row.email)) ? 'opted_out' : '') || emailStop(lead, { suppressedEmails, now });
    if (stop) { skip(row, stop); continue; }
    const excluded = excludedCampaign(lead);
    if (excluded) { skip(row, excluded); continue; }
    const score = Number(String(row.score || '').replace(/,/g, ''));
    load.push({ lead_id: String(lead.id), linkedin_url: profileUrlFromKey(key), profile_key: key, arm,
      score: Number.isFinite(score) ? score : 0, title: String(row.title || '').slice(0, 200), source_batch: String(batch || '').slice(0, 120) });
  }
  const reasons = {};
  for (const item of skipped) reasons[item.reason] = (reasons[item.reason] || 0) + 1;
  return { load, skipped,
    summary: { rows: rows.length, toQueue: load.length, skipped: skipped.length, reasons,
      byArm: { side_by_side: load.filter(item => item.arm === 'side_by_side').length, re_engage: load.filter(item => item.arm === 're_engage').length } } };
}

module.exports = { MAX_ROWS, SKIP, COLUMN_ALIASES, normalizeArm, parseCsv, rowsFromCsv, planLoad };
