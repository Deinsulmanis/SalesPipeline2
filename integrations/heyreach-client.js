'use strict';
/**
 * heyreach-client.js: HeyReach public API client (LinkedIn outreach, ScaleLab only).
 *
 * KILL SWITCH. HEYREACH_ENABLED must be exactly "true". With it off (the
 * default) no request leaves this process: every method throws
 * INTEGRATION_DISABLED before the network is touched.
 *
 * SECRET. HEYREACH_API_KEY is read from the environment and used only as the
 * X-API-KEY request header. It is never logged, returned, or put in an error.
 *
 * RATE LIMIT. HeyReach allows 300 requests a minute across the whole
 * workspace. This client holds itself to HEYREACH_MAX_REQUESTS_PER_MINUTE
 * (default 120, never above 300) with a sliding one-minute window, and runs one
 * request at a time.
 *
 * RETRIES. A network error, a timeout, HTTP 429 and HTTP 5xx are retried with
 * bounded exponential backoff (429 honours Retry-After). Adding a lead that is
 * already in the campaign updates it rather than duplicating it
 * (updatedLeadsCount), so a repeated add after a lost response is safe.
 * 400 / 401 / 404 are never retried.
 */

const DEFAULT_BASE_URL = 'https://api.heyreach.io/api/public';
const HARD_RATE_LIMIT = 300;
const DEFAULT_RATE_LIMIT = 120;
const WINDOW_MS = 60 * 1000;
const MAX_PAGE_SIZE = 100;      // GetAll: up to 100 campaigns per request
const MAX_LEADS_PER_REQUEST = 100;
const CUSTOM_FIELD_NAME = /^[A-Za-z0-9_]+$/;

class HeyReachError extends Error {
  constructor(message, { status = 0, retryable = false, code = 'HEYREACH_ERROR' } = {}) {
    super(message);
    this.name = 'HeyReachError';
    this.status = status;
    this.retryable = retryable;
    this.code = code;
  }
}

function heyreachConfig(env = process.env) {
  const limit = Number.parseInt(env.HEYREACH_MAX_REQUESTS_PER_MINUTE || '', 10);
  const timeout = Number.parseInt(env.HEYREACH_REQUEST_TIMEOUT_MS || '', 10);
  return {
    enabled: env.HEYREACH_ENABLED === 'true',
    apiKeyConfigured: Boolean(String(env.HEYREACH_API_KEY || '').trim()),
    webhookSecretConfigured: String(env.HEYREACH_WEBHOOK_SECRET || '').trim().length >= 16,
    baseUrl: String(env.HEYREACH_API_BASE_URL || DEFAULT_BASE_URL).trim().replace(/\/+$/, ''),
    requestsPerMinute: Number.isInteger(limit) && limit > 0 ? Math.min(limit, HARD_RATE_LIMIT) : DEFAULT_RATE_LIMIT,
    timeoutMs: Number.isInteger(timeout) && timeout >= 1000 ? Math.min(timeout, 60000) : 15000,
  };
}

const defaultSleep = ms => new Promise(resolve => setTimeout(resolve, ms));

/** Text HeyReach sent back, made safe to show an operator: one line, no control characters, bounded. */
function providerMessage(body) {
  const raw = body && typeof body === 'object' ? (body.errorMessage || body.detail || body.title || body.message || '') : '';
  return String(raw || '').replace(/[\x00-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200);
}

function retryAfterMs(headers) {
  const raw = headers && typeof headers.get === 'function' ? headers.get('retry-after') : '';
  const seconds = Number.parseFloat(raw || '');
  return Number.isFinite(seconds) && seconds >= 0 ? Math.min(seconds * 1000, 60000) : null;
}

function createHeyReachClient({
  env = process.env, fetchImpl = global.fetch, sleep = defaultSleep, now = () => Date.now(),
  maxRetries = 3, baseDelayMs = 500,
} = {}) {
  const stamps = [];           // request start times inside the current window
  let chain = Promise.resolve();

  async function takeSlot(limit) {
    for (;;) {
      const at = now();
      while (stamps.length && at - stamps[0] >= WINDOW_MS) stamps.shift();
      if (stamps.length < limit) { stamps.push(at); return; }
      await sleep(Math.max(1, WINDOW_MS - (at - stamps[0])));
    }
  }

  async function attempt(method, path, body, config, apiKey) {
    let response;
    try {
      response = await fetchImpl(`${config.baseUrl}${path}`, {
        method, signal: AbortSignal.timeout(config.timeoutMs),
        headers: { 'X-API-KEY': apiKey, Accept: 'application/json', ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    } catch (error) {
      const timedOut = /timeout|abort/i.test(String(error && error.name));
      throw new HeyReachError(timedOut ? 'HeyReach request timed out' : 'HeyReach request failed (network error)',
        { retryable: true, code: timedOut ? 'TIMEOUT' : 'NETWORK_ERROR' });
    }
    const text = await response.text().catch(() => '');
    let data = null;
    if (text) { try { data = JSON.parse(text); } catch (_) { data = null; } }
    if (response.ok) return { data, text };
    const status = response.status;
    const detail = providerMessage(data);
    const code = status === 401 || status === 403 ? 'AUTHENTICATION_ERROR'
      : status === 429 ? 'RATE_LIMITED'
        : status === 404 ? 'NOT_FOUND'
          : status === 400 || status === 422 ? 'VALIDATION_ERROR' : 'REQUEST_ERROR';
    const error = new HeyReachError(detail ? `HeyReach ${status}: ${detail}` : `HeyReach request failed (${status})`,
      { status, retryable: status === 429 || status >= 500, code });
    error.retryAfterMs = status === 429 ? retryAfterMs(response.headers) : null;
    throw error;
  }

  async function run(method, path, body) {
    const config = heyreachConfig(env);
    if (!config.enabled) throw new HeyReachError('HeyReach integration is disabled (HEYREACH_ENABLED is not "true")', { code: 'INTEGRATION_DISABLED' });
    const apiKey = String(env.HEYREACH_API_KEY || '').trim();
    if (!apiKey) throw new HeyReachError('HEYREACH_API_KEY is not configured', { code: 'CONFIGURATION_ERROR' });
    if (!/^https:\/\//i.test(config.baseUrl)) throw new HeyReachError('HEYREACH_API_BASE_URL must be an https URL', { code: 'CONFIGURATION_ERROR' });
    for (let tries = 0; ; tries += 1) {
      await takeSlot(config.requestsPerMinute);
      try {
        return await attempt(method, path, body, config, apiKey);
      } catch (error) {
        if (!(error instanceof HeyReachError) || !error.retryable || tries >= maxRetries) throw error;
        const backoff = Math.min(baseDelayMs * (2 ** tries), 8000);
        await sleep(error.retryAfterMs !== null && error.retryAfterMs !== undefined ? Math.max(error.retryAfterMs, backoff) : backoff);
      }
    }
  }

  /** One request at a time, in call order. A failed request does not block the next. */
  function request(method, path, body) {
    const result = chain.then(() => run(method, path, body));
    chain = result.catch(() => {});
    return result;
  }

  async function checkApiKey() {
    await request('GET', '/auth/CheckApiKey');
    return { ok: true };
  }

  /** Every campaign matching the filter: [{ id, name, status, createdAt, accountIds, listId, listName }]. */
  async function listCampaigns({ keyword = '', statuses = [], accountIds = [], maxPages = 20 } = {}) {
    const all = [];
    const seen = new Set();
    for (let page = 0; page < maxPages; page += 1) {
      const { data } = await request('POST', '/campaign/GetAll', {
        offset: page * MAX_PAGE_SIZE, limit: MAX_PAGE_SIZE,
        ...(keyword ? { keyword: String(keyword) } : {}),
        ...(statuses.length ? { statuses } : {}),
        ...(accountIds.length ? { accountIds } : {}),
      });
      const items = Array.isArray(data && data.items) ? data.items : [];
      for (const item of items) {
        const id = String(item.id ?? '');
        if (!id || seen.has(id)) continue;
        seen.add(id);
        all.push({ id, name: String(item.name || ''), status: String(item.status || ''),
          createdAt: String(item.creationTime || ''), accountIds: (item.campaignAccountIds || []).map(String),
          listId: item.linkedInUserListId === null || item.linkedInUserListId === undefined ? '' : String(item.linkedInUserListId),
          listName: String(item.linkedInUserListName || '') });
      }
      const total = Number(data && data.totalCount);
      if (items.length < MAX_PAGE_SIZE || (Number.isFinite(total) && all.length >= total)) return all;
    }
    throw new HeyReachError('HeyReach campaign listing exceeded the page limit', { code: 'PAGINATION_LIMIT' });
  }

  /** The one campaign whose name is exactly `name` (case and surrounding space ignored). */
  async function findCampaignByName(name) {
    const wanted = String(name || '').trim().toLowerCase();
    if (!wanted) throw new HeyReachError('a HeyReach campaign name is required', { code: 'VALIDATION_ERROR' });
    const matches = (await listCampaigns({ keyword: String(name).trim() }))
      .filter(campaign => campaign.name.trim().toLowerCase() === wanted);
    if (!matches.length) throw new HeyReachError(`no HeyReach campaign is named "${String(name).trim().slice(0, 120)}"`, { code: 'CAMPAIGN_NOT_FOUND', status: 404 });
    if (matches.length > 1) throw new HeyReachError(`${matches.length} HeyReach campaigns share that name; rename one or pass the campaign id`, { code: 'CAMPAIGN_AMBIGUOUS', status: 409 });
    return matches[0];
  }

  /**
   * Add leads to a campaign. leads: [{ profileUrl, firstName, lastName,
   * companyName, emailAddress, customUserFields: [{ name, value }] }].
   * Sent in requests of at most 100. Never resumes a paused or finished
   * campaign. Returns { added, updated, failed, requests }.
   */
  async function addLeadsToCampaign(campaignId, leads, { linkedInAccountId = null, chunkSize = MAX_LEADS_PER_REQUEST } = {}) {
    const id = Number(campaignId);
    if (!Number.isInteger(id) || id <= 0) throw new HeyReachError('a numeric HeyReach campaign id is required', { code: 'VALIDATION_ERROR' });
    const list = Array.isArray(leads) ? leads : [];
    for (const lead of list) {
      if (!/^https:\/\/([a-z]{2,3}\.)?linkedin\.com\/in\/[^/?#\s]+\/?$/i.test(String(lead && lead.profileUrl || ''))) {
        throw new HeyReachError('every lead needs a LinkedIn profile URL (https://www.linkedin.com/in/...)', { code: 'VALIDATION_ERROR' });
      }
      for (const field of lead.customUserFields || []) {
        if (!CUSTOM_FIELD_NAME.test(String(field && field.name || ''))) {
          throw new HeyReachError('custom field names may contain only letters, digits and underscores', { code: 'VALIDATION_ERROR' });
        }
      }
    }
    const size = Math.max(1, Math.min(Number(chunkSize) || MAX_LEADS_PER_REQUEST, MAX_LEADS_PER_REQUEST));
    const account = linkedInAccountId === null || linkedInAccountId === undefined || linkedInAccountId === '' ? null : Number(linkedInAccountId);
    if (account !== null && (!Number.isInteger(account) || account <= 0)) {
      throw new HeyReachError('linkedInAccountId must be a positive integer', { code: 'VALIDATION_ERROR' });
    }
    const totals = { added: 0, updated: 0, failed: 0, requests: 0 };
    for (let offset = 0; offset < list.length; offset += size) {
      const chunk = list.slice(offset, offset + size);
      const { data } = await request('POST', '/campaign/AddLeadsToCampaignV2', {
        campaignId: id,
        accountLeadPairs: chunk.map(lead => ({ ...(account === null ? {} : { linkedInAccountId: account }), lead })),
        resumeFinishedCampaign: false, resumePausedCampaign: false,
      });
      totals.requests += 1;
      totals.added += Number(data && data.addedLeadsCount) || 0;
      totals.updated += Number(data && data.updatedLeadsCount) || 0;
      totals.failed += Number(data && data.failedLeadsCount) || 0;
    }
    return totals;
  }

  /**
   * HeyReach's own record of a profile (POST /lead/GetLead). `memberId` is its
   * `linkedin_id`: the "lead member id" StopLeadInCampaign requires.
   */
  async function getLead(profileUrl) {
    if (!/^https:\/\/([a-z]{2,3}\.)?linkedin\.com\/in\/[^/?#\s]+\/?$/i.test(String(profileUrl || ''))) {
      throw new HeyReachError('a LinkedIn profile URL is required to look a lead up', { code: 'VALIDATION_ERROR' });
    }
    const { data } = await request('POST', '/lead/GetLead', { profileUrl: String(profileUrl) });
    const memberId = String((data && data.linkedin_id) ?? '').trim();
    return { memberId, fullName: String((data && (data.fullName || [data.firstName, data.lastName].filter(Boolean).join(' '))) || ''),
      company: String((data && data.companyName) || '') };
  }

  /**
   * Stop a lead's progression in a campaign (POST /campaign/StopLeadInCampaign).
   * HeyReach requires all three: campaignId, leadUrl and leadMemberId (the
   * profile's `linkedin_id`, from getLead). This does not withdraw a connection
   * request already sent: HeyReach has no call for that.
   */
  async function stopLeadInCampaign({ campaignId, leadUrl, leadMemberId = '' }) {
    const id = Number(campaignId);
    if (!Number.isInteger(id) || id <= 0) throw new HeyReachError('a numeric HeyReach campaign id is required', { code: 'VALIDATION_ERROR' });
    if (!/^https:\/\/([a-z]{2,3}\.)?linkedin\.com\/in\/[^/?#\s]+\/?$/i.test(String(leadUrl || ''))) {
      throw new HeyReachError('a LinkedIn profile URL is required to stop a lead', { code: 'VALIDATION_ERROR' });
    }
    const memberId = String(leadMemberId || '').trim();
    if (!memberId) throw new HeyReachError('the lead member id is required to stop a lead', { code: 'MEMBER_ID_UNKNOWN' });
    await request('POST', '/campaign/StopLeadInCampaign', { campaignId: id, leadMemberId: memberId, leadUrl: String(leadUrl) });
    return { stopped: true };
  }

  return { checkApiKey, listCampaigns, findCampaignByName, addLeadsToCampaign, getLead, stopLeadInCampaign };
}

module.exports = { HeyReachError, heyreachConfig, createHeyReachClient, providerMessage,
  DEFAULT_BASE_URL, HARD_RATE_LIMIT, DEFAULT_RATE_LIMIT, MAX_LEADS_PER_REQUEST };
