'use strict';

const { google } = require('googleapis');
const { DEFAULT_INBOX_DAILY_LIMIT, DEFAULT_INBOX_PER_RUN_LIMIT } = require('./gmail-sender-capacity');
const { DEFAULT_CLIENT_ID, resolveClientId } = require('./clients/registry');
const { senderPolicyBlockers, senderPreparationBlockers, cappedDailyLimit } = require('./clients/sender-policy');
const { delegatedMailbox } = require('./clients/sender-delegation');

const STATUSES = new Set(['warming', 'ready', 'active', 'paused', 'error']);

// scalelabaiteam.com exists only for US staffing-agency outreach. It is
// staffing-only by identity, not just by flag, so a GMAIL_INBOX_REGISTRY_JSON
// override that omits staffingOnly can never widen it to other niches.
const STAFFING_ONLY_SENDER_IDS = Object.freeze(['scalelabaiteam']);
const STAFFING_ONLY_SENDER_EMAILS = Object.freeze(['deins@scalelabaiteam.com']);

function isStaffingOnlySender(sender = {}) {
  if (sender.clientId === 'jole' && delegatedMailbox(sender)) return false;
  return sender?.staffingOnly === true
    || STAFFING_ONLY_SENDER_IDS.includes(String(sender?.id || '').trim())
    || STAFFING_ONLY_SENDER_EMAILS.includes(String(sender?.email || '').trim().toLowerCase());
}

const DEFAULT_SECONDARY_INBOXES = Object.freeze([
  Object.freeze({
    id: 'scalelabaiteam',
    email: 'deins@scalelabaiteam.com',
    status: 'warming',
    tokenEnv: 'GMAIL_SCALELABAITEAM_TOKEN_JSON',
    dailyLimit: DEFAULT_INBOX_DAILY_LIMIT,
    perRunLimit: DEFAULT_INBOX_PER_RUN_LIMIT,
    observerEnabled: true,
    staffingOnly: true,
  }),
  // New mailbox on the established scalelabai.ca domain. Smartlead warms it
  // independently; campaign sends use this Gmail sender only after the
  // operator activates it behind the healthy-observer gate. Conservative
  // caps: 20/day (raised from 10 on 2026-09-24) spread at 2 per window, so the
  // ten weekday windows are its whole day. Raise them by hand.
  Object.freeze({
    id: 'deniels',
    email: 'deniels@scalelabai.ca',
    status: 'warming',
    tokenEnv: 'GMAIL_DENIELS_TOKEN_JSON',
    dailyLimit: 20,
    perRunLimit: 2,
    observerEnabled: true,
  }),
  // Second mailbox on tryscalelabai.ca, same pattern and caps as deniels:
  // 20/day (raised from 10 on 2026-09-24) at 2 per window.
  Object.freeze({
    id: 'deniels_tryscalelabai',
    email: 'deniels@tryscalelabai.ca',
    status: 'warming',
    tokenEnv: 'GMAIL_DENIELS_TRYSCALELABAI_TOKEN_JSON',
    dailyLimit: 20,
    perRunLimit: 2,
    observerEnabled: true,
  }),
  // ScaleLab's three pre-warmed Zapmail inboxes on outreachplateau.co
  // (connected 2026-11-19). Explicitly ScaleLab's, sending as Deins Ulmanis.
  // Warm-up is complete, so they register as `ready`. Raised 2026-11-23 at the
  // owner's request from 20/day at 2 per window to 25/day at 3 per window
  // (10 windows x 3 = 30, so the 25/day limit binds; at 2 per window the
  // windows alone would cap them at 20). Ready is not active: nothing sends
  // until each is activated, which re-checks credential and observer health first.
  // The observer starts "from now onward", so the warm-up history already in
  // these mailboxes is never read as prospect replies.
  ...[
    ['outreachplateau_zoe', 'zoe@outreachplateau.co'],
    ['outreachplateau_merrick', 'merrick@outreachplateau.co'],
    ['outreachplateau_dave', 'dave@outreachplateau.co'],
  ].map(([id, email]) => Object.freeze({
    id, email, clientId: 'scalelab', status: 'ready',
    tokenEnv: `GMAIL_${id.toUpperCase()}_TOKEN_JSON`,
    dailyLimit: 25, perRunLimit: 3, observerEnabled: true,
    fromName: 'Deins Ulmanis',
  })),
  // ScaleLab's three scalelabaigroup.com inboxes (connected 2026-11-25), still
  // in warm-up. `warming` sends nothing: when warm-up is done the owner marks
  // each ready and activates it in Settings, which re-checks credential and
  // observer health first. Their caps match the outreachplateau inboxes
  // (25/day, 3 per window) so activation needs no code change. deins@ and
  // ulmanis@ send as Deins Ulmanis; deniels@ keeps the same sender name as
  // deniels@scalelabai.ca. The observer starts "from now onward", so warm-up
  // mail is never read as prospect replies.
  // The nine meetscaleawaylabai.com / scalelabaidigital.com /
  // scalelabaipartners.com inboxes (connected 2026-11-30) follow the same
  // rules: warming, 25/day and 3 per window, same sender names.
  ...[
    ['scalelabaigroup_deins', 'deins@scalelabaigroup.com', 'Deins Ulmanis'],
    ['scalelabaigroup_deniels', 'deniels@scalelabaigroup.com', ''],
    ['scalelabaigroup_ulmanis', 'ulmanis@scalelabaigroup.com', 'Deins Ulmanis'],
    ...['meetscaleawaylabai', 'scalelabaidigital', 'scalelabaipartners'].flatMap(domain => [
      [`${domain}_deins`, `deins@${domain}.com`, 'Deins Ulmanis'],
      [`${domain}_deniels`, `deniels@${domain}.com`, ''],
      [`${domain}_ulmanis`, `ulmanis@${domain}.com`, 'Deins Ulmanis'],
    ]),
  ].map(([id, email, fromName]) => Object.freeze({
    id, email, clientId: 'scalelab', status: 'warming',
    tokenEnv: `GMAIL_${id.toUpperCase()}_TOKEN_JSON`,
    dailyLimit: 25, perRunLimit: 3, observerEnabled: true,
    ...(fromName ? { fromName } : {}),
  })),
  // Jole BTX LLC's six cold-sending mailboxes (client `jole`), scoped to
  // Jole's one campaign, at Jole's launch capacity: 20/day (the client's hard
  // per-inbox ceiling) and 2 per scheduled window. Readiness is the runtime
  // lifecycle (mark ready → activate); send authority is NOT: until
  // CLIENT_SENDING_AUTHORIZED names jole, Jole's sender policy holds every
  // one of these non-sending, whatever its status. Jorge's corporate
  // jolebtx.com is never a sender.
  ...[
    ['jole_group_jorge', 'jorge@jolebtxgroup.com'],
    ['jole_group_jguerrero', 'j.guerrero@jolebtxgroup.com'],
    ['jole_team_jorge', 'jorge@jolebtxteam.com'],
    ['jole_team_jguerrero', 'j.guerrero@jolebtxteam.com'],
    ['jole_industrial_jorge', 'jorge@joleindustrial.com'],
    ['jole_industrial_jguerrero', 'j.guerrero@joleindustrial.com'],
  ].map(([id, email]) => Object.freeze({
    id, email, clientId: 'jole', status: 'warming',
    tokenEnv: `GMAIL_${id.toUpperCase()}_TOKEN_JSON`,
    dailyLimit: 20, perRunLimit: 2, observerEnabled: true,
    allowedCampaignIds: Object.freeze(['jole-btx-employer-acquisition']),
  })),
]);

function parseEntry(entry, index, seenIds, seenEmails, env = process.env) {
  const id = String(entry?.id || '').trim();
  const email = String(entry?.email || '').trim().toLowerCase();
  const status = String(entry?.status || 'warming').trim().toLowerCase();
  const tokenEnv = String(entry?.tokenEnv || '').trim();
  const dailyLimit = Number(entry?.dailyLimit ?? 0);
  const perRunLimit = Number(entry?.perRunLimit ?? DEFAULT_INBOX_PER_RUN_LIMIT);
  const observerEnabled = entry?.observerEnabled !== false;
  const staffingOnly = entry?.staffingOnly === true;
  // Optional per-inbox sender display name (the From name). Plain text only.
  const fromName = String(entry?.fromName ?? '').replace(/[\r\n"<>]/g, '').trim().slice(0, 80);
  // The managed client this inbox serves. Omitted means the default client,
  // which is every inbox that existed before clients did. An unknown client is
  // a configuration error, never a silent default.
  const rawClientId = String(entry?.clientId ?? '').trim();
  if (!id || !/^[a-z0-9_-]+$/i.test(id)) throw new Error(`Gmail inbox entry ${index + 1} has an invalid id`);
  if (!/^\S+@\S+\.\S+$/.test(email)) throw new Error(`Gmail inbox ${id} has an invalid email`);
  if (!STATUSES.has(status)) throw new Error(`Gmail inbox ${id} has an invalid status`);
  if (tokenEnv === 'GMAIL_TOKEN_JSON') throw new Error(`Gmail inbox ${id} cannot reuse the live primary token variable`);
  if (!/^GMAIL_[A-Z0-9_]+_TOKEN_JSON$/.test(tokenEnv)) throw new Error(`Gmail inbox ${id} has an invalid tokenEnv`);
  if (!Number.isInteger(dailyLimit) || dailyLimit < 0) throw new Error(`Gmail inbox ${id} has an invalid dailyLimit`);
  if (!Number.isInteger(perRunLimit) || perRunLimit < 0) throw new Error(`Gmail inbox ${id} has an invalid perRunLimit`);
  let clientId = '';
  if (rawClientId) {
    const resolved = resolveClientId(rawClientId);
    if (!resolved.ok) throw new Error(`Gmail inbox ${id} names an unknown client`);
    clientId = resolved.clientId;
  }
  if (id === 'primary') throw new Error('The primary Gmail sender cannot be duplicated in the secondary registry');
  if (staffingOnly && clientId && clientId !== DEFAULT_CLIENT_ID && !(clientId === 'jole' && delegatedMailbox({ id, email }))) throw new Error(`Gmail inbox ${id} cannot be staffing-only for another client`);
  if (seenIds.has(id) || seenEmails.has(email)) throw new Error(`Duplicate Gmail inbox entry: ${id}`);
  seenIds.add(id); seenEmails.add(email);
  // A managed client's sender: campaign allowlist, per-inbox hard ceiling and
  // domain rules from its client's senderPolicy (clients/sender-policy.js).
  // Violations block the sender instead of throwing, so one bad managed-client
  // row cannot invalidate the ScaleLab inboxes beside it.
  const managed = Boolean(clientId && clientId !== DEFAULT_CLIENT_ID);
  const allowedCampaignIds = managed && Array.isArray(entry?.allowedCampaignIds)
    ? Object.freeze(entry.allowedCampaignIds.map(value => String(value || '').trim()).filter(Boolean)) : null;
  const draft = { id, email, clientId, ...(allowedCampaignIds ? { allowedCampaignIds } : {}) };
  const policyBlockers = senderPolicyBlockers(draft, env);
  // Preparation is judged separately from sending (see clients/send-policy.js):
  // a managed inbox may be readied and assigned leads while the client's final
  // send authorization is off, and stays non-sending until it is on.
  const preparationBlockers = managed ? senderPreparationBlockers(draft) : null;
  const effectiveDailyLimit = cappedDailyLimit(draft, dailyLimit);
  return Object.freeze({
    id, email, status, tokenEnv, dailyLimit: effectiveDailyLimit, perRunLimit, observerEnabled, provider: 'gmail',
    ...(staffingOnly ? { staffingOnly } : {}),
    ...(fromName ? { fromName } : {}),
    ...(clientId ? { clientId } : {}),
    ...(allowedCampaignIds ? { allowedCampaignIds } : {}),
    ...(effectiveDailyLimit !== dailyLimit ? { configuredDailyLimit: dailyLimit } : {}),
    ...(policyBlockers.length ? { policyBlockers: Object.freeze(policyBlockers) } : {}),
    ...(managed ? {
      preparationBlockers: Object.freeze(preparationBlockers),
      clientAuthorized: !policyBlockers.some(reason => reason.startsWith('client sending is not authorized')),
    } : {}),
  });
}

function parseRegistry(raw = process.env.GMAIL_INBOX_REGISTRY_JSON || '[]', env = process.env) {
  let entries;
  try { entries = JSON.parse(raw || '[]'); } catch (_) { throw new Error('GMAIL_INBOX_REGISTRY_JSON must be valid JSON'); }
  if (!Array.isArray(entries)) throw new Error('GMAIL_INBOX_REGISTRY_JSON must be a JSON array');
  const seenIds = new Set();
  const seenEmails = new Set();
  return entries.map((entry, index) => parseEntry(entry, index, seenIds, seenEmails, env));
}

function withDefaultInboxes(entries = [], env = process.env) {
  const seenIds = new Set(entries.map(entry => entry.id));
  const seenEmails = new Set(entries.map(entry => entry.email));
  const extras = [];
  for (const def of DEFAULT_SECONDARY_INBOXES) {
    if (seenIds.has(def.id) || seenEmails.has(def.email)) continue;
    extras.push(parseEntry(def, entries.length + extras.length, seenIds, seenEmails, env));
  }
  return isolateManagedCredentials([...entries, ...extras]);
}

// One mailbox, one credential. A managed client's inbox whose token variable
// is shared with any other inbox could send as the wrong account, so it is
// blocked (not thrown: a bad managed-client row never takes ScaleLab's
// registry down). ScaleLab's own rows keep exactly their existing rules.
function isolateManagedCredentials(entries) {
  const uses = new Map();
  for (const entry of entries) uses.set(entry.tokenEnv, (uses.get(entry.tokenEnv) || 0) + 1);
  return entries.map(entry => {
    const managed = entry.clientId && entry.clientId !== DEFAULT_CLIENT_ID;
    if (!managed || uses.get(entry.tokenEnv) < 2) return entry;
    const reason = `${entry.tokenEnv} is shared with another inbox; each mailbox needs its own credential`;
    return Object.freeze({ ...entry, policyBlockers: Object.freeze([...(entry.policyBlockers || []), reason]),
      preparationBlockers: Object.freeze([...(entry.preparationBlockers || []), reason]) });
  });
}

function sendEligibleFor(entry, env = process.env) {
  const credentialConfigured = entry.id === 'primary'
    ? Boolean(env.GMAIL_TOKEN_JSON || entry.credentialConfigured)
    : Boolean(env[entry.tokenEnv] || entry.credentialConfigured);
  return entry.status === 'active' && entry.dailyLimit > 0 && credentialConfigured && !entry.policyBlockers?.length;
}

function publicRegistry(entries, env = process.env) {
  return entries.map(entry => ({
    id: entry.id, email: entry.email, status: entry.status,
    dailyLimit: entry.dailyLimit, perRunLimit: entry.perRunLimit ?? DEFAULT_INBOX_PER_RUN_LIMIT,
    observerEnabled: entry.observerEnabled !== false, provider: 'gmail',
    credentialConfigured: Boolean(env[entry.tokenEnv]),
    sendEligible: sendEligibleFor(entry, env),
    clientId: entry.clientId || DEFAULT_CLIENT_ID,
    ...(entry.allowedCampaignIds ? { allowedCampaignIds: [...entry.allowedCampaignIds] } : {}),
    ...(entry.configuredDailyLimit !== undefined ? { configuredDailyLimit: entry.configuredDailyLimit } : {}),
    ...(entry.policyBlockers?.length ? { policyBlockers: [...entry.policyBlockers] } : {}),
    ...(entry.preparationBlockers ? {
      preparationBlockers: [...entry.preparationBlockers], clientAuthorized: entry.clientAuthorized === true,
      preparationReady: preparationReadyFor(entry, env),
    } : {}),
  }));
}

/**
 * A managed inbox that is operationally ready: active, capacity configured,
 * credentialed and clear of every preparation blocker. It may be assigned and
 * queued leads. It is NOT send eligible unless sendEligible says so, which also
 * requires the client's final send authorization.
 */
function preparationReadyFor(entry, env = process.env) {
  if (!entry.preparationBlockers) return false;
  const credentialConfigured = Boolean(env[entry.tokenEnv] || entry.credentialConfigured);
  return entry.status === 'active' && entry.dailyLimit > 0 && credentialConfigured && !entry.preparationBlockers.length;
}

function assertDormant(entry) {
  if (entry.status !== 'warming' || sendEligibleFor(entry, {})) {
    throw new Error(`${entry.email} is not locked in warming mode`);
  }
  return true;
}

function credentialsFor(entry, env = process.env) {
  const raw = env[entry.tokenEnv];
  if (!raw) throw new Error(`${entry.tokenEnv} is not configured`);
  let credentials;
  try { credentials = JSON.parse(raw); } catch (_) { throw new Error(`${entry.tokenEnv} must contain valid token JSON`); }
  if (!credentials.refresh_token) throw new Error(`${entry.tokenEnv} is missing a refresh_token`);
  return credentials;
}

async function verifyInbox(entry, options = {}) {
  const env = options.env || process.env;
  const auth = options.auth || new google.auth.OAuth2(env.GMAIL_SECONDARY_GOOGLE_CLIENT_ID, env.GMAIL_SECONDARY_GOOGLE_CLIENT_SECRET, env.GMAIL_SECONDARY_GOOGLE_REDIRECT_URI);
  auth.setCredentials(credentialsFor(entry, env));
  const gmail = options.gmail || google.gmail({ version: 'v1', auth });
  return verifyMailboxAccess({
    gmail, expectedEmail: entry.email,
    result: {
      status: entry.status, dailyLimit: entry.dailyLimit, perRunLimit: entry.perRunLimit,
      credentialConfigured: true, observerEnabled: entry.observerEnabled !== false,
      sendEligible: entry.status === 'active' && entry.dailyLimit > 0,
    },
  });
}

async function verifyMailboxAccess({ gmail, expectedEmail, result = {} } = {}) {
  if (!gmail || !expectedEmail) throw new Error('Gmail client and expected mailbox identity are required');
  const profile = await gmail.users.getProfile({ userId: 'me' });
  const authenticatedEmail = String(profile.data.emailAddress || '').trim().toLowerCase();
  const expected = String(expectedEmail).trim().toLowerCase();
  if (authenticatedEmail !== expected) throw new Error(`Credential belongs to ${authenticatedEmail || 'an unknown account'}, not ${expected}`);
  const listed = await gmail.users.messages.list({ userId: 'me', maxResults: 1 });
  const first = listed.data.messages?.[0];
  if (first?.id) {
    await gmail.users.messages.get({ userId: 'me', id: first.id, format: 'metadata', metadataHeaders: ['From', 'To'] });
  }
  return {
    email: expected, authenticated: true, identityVerified: true,
    messageListAccess: true, messageGetAccess: first?.id ? true : null,
    ...result,
  };
}

function parseRuntimeOverlay(raw = process.env.GMAIL_SENDER_RUNTIME_JSON || '[]') {
  if (!raw) return [];
  let rows;
  try { rows = JSON.parse(raw); } catch (_) { throw new Error('GMAIL_SENDER_RUNTIME_JSON must be valid JSON'); }
  if (!Array.isArray(rows)) throw new Error('GMAIL_SENDER_RUNTIME_JSON must be a JSON array');
  return rows.map((row, index) => {
    const id = String(row?.id || row?.senderInboxId || '').trim();
    const status = String(row?.status || '').trim().toLowerCase();
    if (!id) throw new Error(`Gmail sender runtime row ${index + 1} has an invalid id`);
    if (status && !STATUSES.has(status)) throw new Error(`Gmail sender runtime ${id} has an invalid status`);
    return { id, status };
  }).filter(row => row.status);
}

function applySenderRuntime(senders = [], overlay = []) {
  const byId = new Map((overlay || []).map(row => [String(row.id || '').trim(), row]));
  return senders.map(sender => {
    const patch = byId.get(sender.id);
    if (!patch) return sender;
    const status = String(patch.status || sender.status).trim().toLowerCase();
    return {
      ...sender,
      status,
      sendEligible: status === 'active' && sender.dailyLimit > 0 && sender.credentialConfigured && !sender.policyBlockers?.length,
      ...(sender.preparationBlockers ? {
        preparationReady: status === 'active' && sender.dailyLimit > 0 && sender.credentialConfigured && !sender.preparationBlockers.length,
      } : {}),
    };
  });
}

module.exports = {
  STATUSES, DEFAULT_SECONDARY_INBOXES, STAFFING_ONLY_SENDER_IDS, isStaffingOnlySender,
  parseRegistry, withDefaultInboxes, publicRegistry, assertDormant,
  credentialsFor, verifyInbox, verifyMailboxAccess, sendEligibleFor, preparationReadyFor,
  parseRuntimeOverlay, applySenderRuntime,
};
