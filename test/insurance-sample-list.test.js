'use strict';
// Insurance Campaign 1 sample list (owner brief 2026-12-03): the generator
// (state workers' comp renewals, GetLeads hiring), the one-page PDF, the reply
// trigger (Gmail draft with the PDF, owner SMS, never sent), the dashboard
// button and the download. Synthetic fixtures only: every employer, agency,
// address and id here is invented, and no network is touched.
const test = require('node:test');
const assert = require('node:assert/strict');
const zlib = require('node:zlib');
const { PDFDocument, PDFName } = require('pdf-lib');

const sources = require('../integrations/insurance-sample-sources');
const sample = require('../integrations/insurance-sample-list');
const { renderSamplePdf, PAGE } = require('../integrations/insurance-sample-pdf');
const sampleFlow = require('../integrations/insurance-sample-list-flow');
const route = require('../integrations/insurance-sample-route');
const { createInsuranceSampleStore, sha256 } = require('../integrations/insurance-sample-store');
const { buildDraftRawWithAttachments } = require('../integrations/email-alternative');
const { createGetLeadsJobsClient } = require('../integrations/getleads-jobs');
const { classifyScaleLabReply, verifiedContext } = require('../integrations/scalelab-response-classification');
const { draftSampleListForAction, autoSendReadyDrafts, eventIds } = require('../integrations/scalelab-sample-list-flow');
const { queueRoutedReplies, dispatchDueAlerts, setSampleAlert, SAMPLE_ALERT_HOLD_MS } = require('../integrations/scalelab-reply-alerts');
const { appendStaffingComplianceFooter, staffingComplianceError } = require('../integrations/staffing-compliance');
const insImport = require('../integrations/insurance-campaign-1-import');
const { BUSINESS_TIMEZONE } = require('../integrations/business-clock');
const { wallClockInstant } = require('../test-support/zone-clock');

// 10:00 on 2026-12-03 on the business clock, from the runtime's own zone data.
const NOW = new Date(wallClockInstant(BUSINESS_TIMEZONE, '2026-12-03T10:00'));
const NIGHT = new Date(wallClockInstant(BUSINESS_TIMEZONE, '2026-12-03T22:30'));
const SIX_AM = new Date(wallClockInstant(BUSINESS_TIMEZONE, '2026-12-04T06:00'));
const WINDOW = sources.renewalWindow(NOW);
const ENV = { INSURANCE_SAMPLE_LIST_ENABLED: 'true', SCALELAB_FAST_REPLY_ENABLED: 'true', SCALELAB_REPLY_SMS_ENABLED: 'true',
  TELNYX_API_KEY: 'test-key', TELNYX_FROM_NUMBER: '+15555550100', OWNER_ALERT_SMS_TO: '+15555550199' };

// Leads come from the campaign's own import, so they carry a sealed profile.
let ids = 0;
function insLead(extra = {}, leadExtra = {}) {
  const row = { email: 'pat@fixtureriskadvisors.com', first_name: 'Pat', last_name: 'Nguyen', title: 'President', tier: '1',
    agency: 'Fixture Risk Advisors', domain: 'fixtureriskadvisors.com', city: 'San Antonio', state: 'TX', office_count: '1',
    specialties: 'workers comp; construction', wc_focus: 'yes', icp_reason: 'independent Texas agency',
    evidence_url: 'https://fixtureriskadvisors.com/business', email_status: 'verified', cohort: 'A_TX', source: 'fixture',
    writes_trucking: '', writes_contractors: '', writes_manufacturing: '', hook_segment: '', final_hook: 'renewal_list_tx', ...extra };
  const result = insImport.evaluateInsuranceImport({ schema: insImport.INS_IMPORT_SCHEMA, sourcing_run_id: 'fixture', records: [{ row }] },
    {}, { now: () => NOW.toISOString(), newId: () => `inslead${++ids}` });
  assert.equal(result.accepted.length, 1, JSON.stringify(result.refusals));
  return { ...result.accepted[0].lead, ...leadExtra };
}
const TX_LEAD = insLead();
const OR_LEAD = insLead({ city: 'Salem', state: 'OR', cohort: 'B', final_hook: 'renewal_list_or', email: 'ana@orfixtureagency.com', domain: 'orfixtureagency.com', first_name: 'Ana' });
const AZ_LEAD = insLead({ city: 'Phoenix', state: 'AZ', cohort: 'B', final_hook: 'hiring_growth', email: 'lee@azfixtureagency.com', domain: 'azfixtureagency.com', first_name: 'Lee', agency: 'Desert Fixture Insurance Group' });

// ── synthetic state data ─────────────────────────────────────────────────────
const plusDays = n => sources.addDays(WINDOW.from, n);
const txRow = (n, extra = {}) => ({ insured_employer_name: `LONE STAR FABRICATION ${n} LLC`, insured_employer_city: 'SAN ANTONIO',
  insured_employer_state: 'TX', insured_employer_zip: '78219', policy_expiration_date: `${plusDays(n)}T00:00:00.000`,
  governing_class_code: '3632', state_standard_premium: String(60000 + n * 1000), coverage_provider_name: 'TEXAS MUTUAL INSURANCE COMPANY', ...extra });
const orRow = (n, extra = {}) => ({ legal_business_name: `CASCADE MILLWORK ${n} LLC`, dba_name: '', ppb_city: 'SALEM', ppb_state: 'OR',
  county_code: '47', naics: '321918', naics_description: 'OTHER MILLWORK (INCLUDING FLOORING)', employees_range: '50-99',
  liad_end_date: `${plusDays(n)}T00:00:00.000`, insurer_name: 'SAIF CORPORATION', entity_code: '3', ownership: '50', ...extra });

function fakeSocrata({ tx = [], txMetro = null, txZips = [{ insured_employer_zip: '78219' }], or = [], orMetro = null, orCounty = [{ county_code: '47', count: '900' }] } = {}) {
  const calls = [];
  return { calls,
    async freshness(source) { return source.key === 'tx' ? '2026-11-02' : '2026-11-03'; },
    async query(source, params) {
      calls.push({ source: source.key, params });
      if (params.$select === 'insured_employer_zip') return txZips;
      if (params.$group === 'county_code') return orCounty;
      if (source.key === 'tx') return /starts_with/.test(params.$where) && txMetro ? txMetro : tx;
      return /county_code in\('47'\)$/.test(params.$where) || !orMetro ? or : orMetro;
    } };
}

// GetLeads: grouped jobs, company facts, then one live check per employer.
function fakeJobs({ companies = 12, staff = 400, growth = 0.2, postingState = 'AZ', extraCompanies = [] } = {}) {
  const calls = { searchJobs: [], searchCompanies: [], searchCompanyJobs: [] };
  const list = [...Array.from({ length: companies }, (_, i) => ({ company_name: `Sonoran Metalworks ${i + 1}`, company_domain: `sonoran${i + 1}.example`, open_role_count: 20 - i })),
    ...extraCompanies];
  return { calls,
    async searchJobs(args) { calls.searchJobs.push(args); return { data: list }; },
    async searchCompanies(args) {
      calls.searchCompanies.push(args);
      return { data: args.domains.slice(0, args.limit).filter(domain => !/staffing/.test(domain)).map(domain => ({ company_name: domain, company_domain: domain,
        linkedin_employee_count_exact: staff, linkedin_employee_growth_rate: growth * 100, company_industry: 'Machinery Manufacturing' })) };
    },
    async searchCompanyJobs(domain) {
      calls.searchCompanyJobs.push(domain);
      return { data: [1, 2, 3].map(k => ({ is_open: 1, company_domain: domain, company_name: domain, geo_admin_district: postingState,
        geo_locality: 'Phoenix', posted_at: '2026-11-28T00:00:00Z', title: k === 1 ? 'CNC Machinist - 2nd Shift' : 'Welder',
        job_urls: { indeed: `https://www.indeed.example/job/${domain}-${k}` } })) };
    } };
}

function pdfText(bytes) {
  const raw = Buffer.from(bytes).toString('latin1');
  const out = [];
  for (const match of raw.matchAll(/stream\r?\n([\s\S]*?)\r?\nendstream/g)) {
    let body = Buffer.from(match[1], 'latin1');
    try { body = zlib.inflateSync(body); } catch (_) { /* uncompressed */ }
    for (const hex of body.toString('latin1').matchAll(/<([0-9A-Fa-f]+)>\s*Tj/g)) out.push(Buffer.from(hex[1], 'hex').toString('latin1'));
  }
  return out.join('\n');
}

// ── the owner's wording ──────────────────────────────────────────────────────
test('S1. draft body, SMS texts, title, footers and signature are the owner\'s exact wording', () => {
  assert.equal(sample.draftBody({ firstName: 'Pat', count: 12, area: 'San Antonio, TX', hook: 'renewal_list_tx' }),
    'Here you go, Pat: 12 San Antonio employers renewing in the next few months. Which of these look like the kind of accounts you want more of?\n\nDeins');
  assert.equal(sample.draftBody({ firstName: 'Lee', count: 9, area: 'Phoenix, AZ', hook: 'hiring_growth' }),
    'Here you go, Lee: 9 Phoenix employers hiring right now. Which of these look like the kind of accounts you want more of?\n\nDeins');
  assert.equal(sample.readySms('Fixture Risk Advisors'), 'Sample list ready for Fixture Risk Advisors. Draft in Gmail.');
  assert.equal(sample.failedSms('Fixture Risk Advisors', 'only 5 employers renewing in the Salem area, OR area'),
    "Sample request from Fixture Risk Advisors: couldn't build the list, only 5 employers renewing in the Salem area, OR area");
  // No email address or link ever reaches the SMS.
  assert.doesNotMatch(sample.readySms('pat@agency.example https://x.example Agency'), /@|https?:/);
  assert.equal(sample.sampleTitle('renewal_list_tx', 'San Antonio, TX'), 'San Antonio, TX employers renewing soon');
  assert.equal(sample.sampleTitle('hiring_growth', 'Arizona'), 'Arizona employers hiring and growing');
  assert.equal(sample.sampleFooter('renewal_list_tx', { source: sources.SOURCES.tx, pulledOn: '2026-12-03' }),
    "Source: Texas Department of Insurance public workers' comp coverage data, pulled December 3, 2026. Not endorsed or supplied by the state. Confirm policy dates with the employer.");
  assert.equal(sample.sampleFooter('renewal_list_or', { source: sources.SOURCES.or, pulledOn: '2026-12-03' }),
    "Source: State of Oregon public workers' comp coverage data, pulled December 3, 2026. Not endorsed or supplied by the state. Confirm policy dates with the employer.");
  assert.equal(sample.sampleFooter('hiring_growth', { checkedOn: '2026-12-03' }), 'Postings checked live on December 3, 2026.');
  assert.equal(sample.SIGNATURE, 'Deins Ulmanis | ScaleLab AI | deins@scalelabai.ca');
  assert.equal(sample.fileName('renewal_list_or', 'Salem area, OR'), 'ScaleLab-AI-sample-Salem-area-OR-renewals.pdf');
  assert.equal(sample.insuranceSampleConfig({}).enabled, false, 'the automatic trigger is off unless enabled');
});

// ── renewal lists ────────────────────────────────────────────────────────────
test('S2. the renewal window is 60 to 120 days out on the business clock', () => {
  assert.deepEqual(WINDOW, { today: '2026-12-03', from: '2027-02-01', to: '2027-04-02' });
});

test('S3. Texas: city first, 10 to 15 industrial employers, exclusions applied, never padded', async () => {
  const rows = [...Array.from({ length: 18 }, (_, i) => txRow(i + 1)),
    txRow(30, { insured_employer_name: 'ALAMO STAFFING SERVICES LLC' }),
    txRow(31, { insured_employer_name: 'RIVERWALK INSURANCE AGENCY LLC' }),
    txRow(32, { insured_employer_name: 'CITY OF SAN ANTONIO' }),
    txRow(33, { governing_class_code: '8810' }),                                       // office class: dropped
    txRow(34, { state_standard_premium: '2500000' }),                                 // too large (headcount proxy)
    txRow(35, { policy_expiration_date: `${sources.addDays(WINDOW.to, 5)}T00:00:00.000` }), // outside the window
    txRow(1)];                                                                         // duplicate employer
  const client = fakeSocrata({ tx: rows });
  const built = await sources.buildRenewalSample({ hook: 'renewal_list_tx', city: 'San Antonio', now: NOW, client });
  assert.equal(built.status, 'ready');
  assert.equal(built.rows.length, 15);
  assert.equal(built.area, 'San Antonio, TX');
  assert.equal(built.freshness, '2026-11-02');
  assert.ok(built.rows.every(row => /^Lone Star Fabrication \d+ LLC$/.test(row.employer)), JSON.stringify(built.rows.map(r => r.employer)));
  assert.equal(new Set(built.rows.map(row => row.employer)).size, 15);
  const first = built.rows[0];
  assert.equal(first.industry, 'Manufacturing (class 3632)');
  assert.match(first.expiring, /^(February|March|April) 2027$/);
  assert.equal(first.why, '$50k to $100k premium, insured with Texas Mutual');
  // Company-level fields only.
  assert.deepEqual(Object.keys(first).sort(), ['city', 'employer', 'expires', 'expiring', 'industry', 'industryKey', 'size', 'why']);
  // The query asks only for in-force, non-PEO, Texas policies in the window.
  const query = client.calls.find(call => call.params.$select && call.params.$select.includes('policy_expiration_date')).params.$where;
  for (const part of ["record_type='I'", "peo_employee_leasing_policy='1'", 'cancellation_effective_date IS NULL', `between '${WINDOW.from}T00:00:00' and '${WINDOW.to}T23:59:59'`]) {
    assert.ok(query.includes(part), part);
  }
});

test('S4. under 8 in the city widens once to the metro; still under 8 fails without padding', async () => {
  const metro = Array.from({ length: 11 }, (_, i) => txRow(i + 1, { insured_employer_city: 'NEW BRAUNFELS' }));
  const widened = await sources.buildRenewalSample({ hook: 'renewal_list_tx', city: 'Seguin', now: NOW,
    client: fakeSocrata({ tx: [txRow(1, { insured_employer_city: 'SEGUIN' })], txMetro: metro, txZips: [{ insured_employer_zip: '78155' }, { insured_employer_zip: '78155' }] }) });
  assert.equal(widened.status, 'ready');
  assert.equal(widened.scope, 'metro');
  assert.equal(widened.area, 'San Antonio area, TX');
  const few = await sources.buildRenewalSample({ hook: 'renewal_list_tx', city: 'Seguin', now: NOW,
    client: fakeSocrata({ tx: [txRow(1)], txMetro: Array.from({ length: 5 }, (_, i) => txRow(i + 2)), txZips: [{ insured_employer_zip: '78155' }] }) });
  assert.equal(few.status, 'too_few');
  assert.equal(few.rows.length, 5, 'the rows found are kept as found, never padded');
  assert.match(few.reason, /^only 5 employers renewing/);
});

test('S5. Oregon: county first, private employers of 11 to 499 staff, excluded industries and names dropped', async () => {
  const rows = [...Array.from({ length: 12 }, (_, i) => orRow(i + 1)),
    orRow(20, { naics: '561320', legal_business_name: 'WILLAMETTE TEMPS LLC' }),       // staffing
    orRow(21, { naics: '524210', legal_business_name: 'SALEM BENEFITS LLC' }),          // insurance
    orRow(22, { employees_range: '500 or more' }),                                       // cannot prove under 1,000
    orRow(23, { ownership: '10' }),                                                      // public
    orRow(24, { naics: '621111', legal_business_name: 'CAPITOL CLINIC LLC' })];         // health care
  const built = await sources.buildRenewalSample({ hook: 'renewal_list_or', city: 'Salem', now: NOW, client: fakeSocrata({ or: rows }) });
  assert.equal(built.status, 'ready');
  assert.equal(built.rows.length, 12);
  assert.equal(built.area, 'Salem, OR');
  assert.equal(built.freshness, '2026-11-03');
  assert.equal(built.rows[0].why, '50 to 99 staff, insured with SAIF');
  assert.equal(built.rows[0].industry, 'Other millwork (including flooring)');
  assert.ok(built.rows.every(row => /^Cascade Millwork \d+ LLC$/.test(row.employer)));
  const nowhere = await sources.buildRenewalSample({ hook: 'renewal_list_or', city: 'Atlantis', now: NOW, client: fakeSocrata({ orCounty: [] }) });
  assert.equal(nowhere.status, 'too_few');
});

test('S6. selection: industrial classes first, other classes only to reach 10, at most 15', () => {
  const row = (n, industryKey, size) => ({ employer: `Employer ${n}`, industryKey, size, expires: '2027-02-10' });
  const picked = sources.selectRows([...Array.from({ length: 6 }, (_, i) => row(i, 'manufacturing', 10 + i)),
    ...Array.from({ length: 8 }, (_, i) => row(20 + i, 'other', 100 + i))]);
  assert.equal(picked.length, 10);
  assert.deepEqual(picked.slice(0, 6).map(r => r.industryKey), Array(6).fill('manufacturing'));
  assert.equal(sources.selectRows(Array.from({ length: 30 }, (_, i) => row(i, 'construction', i))).length, 15);
  for (const name of ['Acme Staffing LLC', 'Riverwalk Insurance Agency', 'County of Bexar', 'Bexar County Hospital District']) {
    assert.ok(sources.excludedName(name), name);
  }
});

// ── hiring and growing ───────────────────────────────────────────────────────
test('S7. hiring: employer-posted live postings, growing, under 1,000 staff; at most 15 company credits per sample, only for live employers', async () => {
  const jobs = fakeJobs({ extraCompanies: [{ company_name: 'Valley Staffing Partners', company_domain: 'valleystaffing.example', open_role_count: 99 },
    { company_name: 'Phoenix Jobs Board', company_domain: 'phxjobs.example', open_role_count: 98 }] });
  const built = await sources.buildHiringSample({ city: 'Phoenix', state: 'AZ', now: NOW, jobs });
  assert.equal(built.status, 'ready');
  assert.equal(built.area, 'Phoenix, AZ');
  assert.equal(built.rows.length, 12);
  assert.ok(built.rows.every(row => row.domain.startsWith('sonoran')), 'staffing agencies and job boards are never listed');
  assert.equal(built.rows[0].roles, '3 open, e.g. CNC Machinist');
  assert.equal(built.rows[0].growth, '+20%');
  assert.deepEqual(built.rows[0].link, { url: `https://www.indeed.example/job/${built.rows[0].domain}-1`, label: 'View on Indeed' });
  assert.equal(built.freshness, '2026-12-03');
  assert.equal(jobs.calls.searchCompanies.length, 1);
  const [company] = jobs.calls.searchCompanies;
  // Paid only for employers whose own postings were already confirmed live, limited to the open slots.
  assert.equal(company.limit, 12);
  assert.deepEqual(company.domains, built.rows.map(row => row.domain).sort((a, b) => Number(a.slice(7, -8)) - Number(b.slice(7, -8))));
  assert.equal(company.employee_profiles_on_linkedin_max, 1000);
  assert.ok(company.exclude_industries.includes('Staffing and Recruiting') && company.exclude_industries.includes('Insurance'));
  assert.equal(jobs.calls.searchJobs[0].region, 'AZ');
  assert.equal(built.creditsUsed, 12);
  // A big market: still at most 15 company rows (15 credits) per sample.
  const big = fakeJobs({ companies: 40 });
  const full = await sources.buildHiringSample({ city: 'Phoenix', state: 'AZ', now: NOW, jobs: big });
  assert.deepEqual([full.rows.length, full.creditsUsed, big.calls.searchCompanies.length, big.calls.searchCompanies[0].domains.length], [15, 15, 1, 24]);
  // Too big, shrinking, or postings in another state: not listed, and the list fails rather than pads.
  for (const options of [{ staff: 5000 }, { growth: -0.1 }, { postingState: 'NV' }]) {
    const jobsFor = fakeJobs(options);
    const none = await sources.buildHiringSample({ city: 'Phoenix', state: 'AZ', now: NOW, jobs: jobsFor });
    assert.equal(none.status, 'too_few', JSON.stringify(options));
    assert.equal(none.rows.length, 0);
    assert.equal(none.area, 'Arizona', 'it widened once, to the state');
    if (options.postingState) assert.equal(jobsFor.calls.searchCompanies.length, 0, 'no live postings: no paid search at all');
  }
});

test('S8. the GetLeads company search refuses a call without a 1 to 25 limit (credit cap), before any network call', async () => {
  let fetched = 0;
  const client = createGetLeadsJobsClient({ env: { GETLEADS_API_KEY: 'test' }, fetchImpl: async () => { fetched += 1; throw new Error('no network'); } });
  for (const limit of [undefined, 0, 26, 2.5, 'all']) {
    await assert.rejects(client.searchCompanies({ domains: ['a.example'], limit }), { code: 'getleads_limit_required' });
  }
  assert.equal(fetched, 0);
});

test('S8b. company search rows arrive as "companies"; a paid search is never retried after a timeout', async () => {
  const mcp = (result, { sid = 's1' } = {}) => ({ ok: true, status: 200, headers: { get: name => (name === 'Mcp-Session-Id' ? sid : null) },
    text: async () => JSON.stringify({ jsonrpc: '2.0', id: 1, result }) });
  const calls = [];
  const fetchImpl = async (_url, init) => {
    const body = JSON.parse(init.body);
    calls.push(body.method + (body.params?.name ? `:${body.params.name}` : ''));
    if (body.method === 'initialize') return mcp({ protocolVersion: '2025-06-18' });
    if (body.method !== 'tools/call') return mcp({});
    return mcp({ content: [{ type: 'text', text: JSON.stringify({ companies: [{ company_domain: 'a.example', linkedin_employee_growth_rate: 12 }], returned: 1 }) }] });
  };
  const client = createGetLeadsJobsClient({ env: { GETLEADS_API_KEY: 'test' }, fetchImpl, sleep: async () => {} });
  const found = await client.searchCompanies({ domains: ['a.example'], limit: 1 });
  assert.deepEqual(found.data, [{ company_domain: 'a.example', linkedin_employee_growth_rate: 12 }]);
  let attempts = 0;
  const slow = createGetLeadsJobsClient({ env: { GETLEADS_API_KEY: 'test' }, sleep: async () => {},
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(init.body);
      if (body.method === 'initialize') return mcp({});
      if (body.method !== 'tools/call') return mcp({});
      attempts += 1; const error = new Error('aborted'); error.name = 'TimeoutError'; throw error;
    } });
  await assert.rejects(slow.searchCompanies({ domains: ['a.example'], limit: 1 }), { code: 'getleads_timeout' });
  assert.equal(attempts, 1, 'a possibly charged search is not repeated');
});

// ── PDF ──────────────────────────────────────────────────────────────────────
test('S9. the PDF is one landscape page with the header, title, prepared-for, footer, signature and live posting links', async () => {
  const built = await sample.buildInsuranceSample({ lead: AZ_LEAD, now: NOW, deps: { jobs: fakeJobs({ companies: 15 }) } });
  assert.equal(built.status, 'ready');
  const doc = await PDFDocument.load(built.pdf);
  assert.equal(doc.getPageCount(), 1);
  const { width, height } = doc.getPage(0).getSize();
  assert.deepEqual([width, height], [PAGE.width, PAGE.height]);
  assert.ok(width > height, 'landscape');
  const text = pdfText(built.pdf);
  for (const part of ['ScaleLab AI', 'Phoenix, AZ employers hiring and growing', 'Prepared for Desert Fixture Insurance Group',
    'Postings checked live on December 3, 2026.', 'Deins Ulmanis | ScaleLab AI | deins@scalelabai.ca', 'Employer', 'Open roles', '12-month']) {
    assert.ok(text.includes(part), `PDF text has "${part}"`);
  }
  const annots = doc.getPage(0).node.Annots();
  assert.equal(annots.size(), 15, 'one link per posting');
  assert.equal(built.body, 'Here you go, Lee: 15 Phoenix employers hiring right now. Which of these look like the kind of accounts you want more of?\n\nDeins');
  assert.equal(built.filename, 'ScaleLab-AI-sample-Phoenix-AZ-hiring.pdf');
  assert.ok(built.pdf.length < 60000);
});

test('S10. fifteen long rows still fit one page (the font steps down); text outside WinAnsi never breaks the render', async () => {
  const long = 'Structural steel erection, ornamental iron and precast concrete installation for commercial projects';
  const rows = Array.from({ length: 15 }, (_, i) => ({ employer: `Very Long Employer Name Number ${i} Holdings Incorporated`, city: 'San Antonio',
    industry: long, expiring: 'March 2027', why: `${long} — “quoted” ✓ 東京` }));
  const { bytes, fontSize } = await renderSamplePdf({ title: 'San Antonio, TX employers renewing soon', preparedFor: 'Prepared for Fixture Risk Advisors',
    dateLabel: 'December 3, 2026', columns: sample.RENEWAL_COLUMNS, rows, footer: sample.sampleFooter('renewal_list_tx', { source: sources.SOURCES.tx, pulledOn: '2026-12-03' }),
    signature: sample.SIGNATURE, createdAt: NOW });
  const doc = await PDFDocument.load(bytes);
  assert.equal(doc.getPageCount(), 1);
  assert.ok(fontSize <= 10 && fontSize >= 6.5);
  assert.ok(pdfText(bytes).includes('Confirm policy dates with the employer.'));
});

test('S11. the build: Texas renewal ready with its data date; unknown hooks, missing data and outages fail with a reason', async () => {
  const ready = await sample.buildInsuranceSample({ lead: TX_LEAD, now: NOW, deps: { socrata: fakeSocrata({ tx: Array.from({ length: 12 }, (_, i) => txRow(i + 1)) }) } });
  assert.equal(ready.status, 'ready');
  assert.deepEqual([ready.rowCount, ready.freshness, ready.pulledOn, ready.sourceLabel, ready.area], [12, '2026-11-02', '2026-12-03', 'Texas Department of Insurance', 'San Antonio, TX']);
  assert.ok(pdfText(ready.pdf).includes("Source: Texas Department of Insurance public workers' comp coverage data, pulled December 3, 2026."));
  const trucking = await sample.buildInsuranceSample({ lead: insLead({ final_hook: 'renewal_list_trucking', email: 'tom@truckfixtureagency.com', domain: 'truckfixtureagency.com', writes_trucking: 'yes' }), now: NOW, deps: {} });
  assert.equal(trucking.status, 'failed');
  const few = await sample.buildInsuranceSample({ lead: OR_LEAD, now: NOW, deps: { socrata: fakeSocrata({ or: [orRow(1), orRow(2)] }) } });
  assert.deepEqual([few.status, few.reason], ['failed', 'only 2 employers renewing in the Salem, OR area']);
  const down = await sample.buildInsuranceSample({ lead: TX_LEAD, now: NOW, deps: { socrata: { freshness: async () => { const e = new Error('timeout'); e.code = 'state_data_timeout'; throw e; } }, log: () => {} } });
  assert.deepEqual([down.status, down.reason], ['failed', 'the state data did not answer']);
});

// ── classification ───────────────────────────────────────────────────────────
const EMAIL_2 = 'Hi Pat, I can put together a short sample of San Antonio employers with workers comp renewals coming up. Want me to send it?';
const offerTurn = () => verifiedContext([{ sourceLeadId: TX_LEAD.id, eventId: 'gmail-sent:1', eventType: 'follow_up_sent', occurredAt: '2026-12-01T17:00:00Z',
  content: EMAIL_2, metadata: JSON.stringify({ gmailThreadId: 'T1', senderInboxId: 'box1', clientId: 'scalelab', gmailMessageId: 'out-1' }) }],
{ leadId: TX_LEAD.id, threadId: 'T1', senderInboxId: 'box1', messageId: 'in-1', occurredAt: '2026-12-03T17:00:00Z' });

test('S12. a clear yes to the insurance offer is a sample_list_request; the same words without our offer are not', () => {
  const context = offerTurn();
  assert.equal(context[0].offerKind, 'insurance');
  for (const text of ['Yes, send them over', 'Sure, send it over', 'Yes please', "I'd like to see them", 'Send me the sample']) {
    assert.equal(classifyScaleLabReply({ text, context, occurredAt: '2026-12-03T17:00:00Z' }).intent, 'sample_list_request', text);
  }
  assert.notEqual(classifyScaleLabReply({ text: 'Yes, send them over', context: [], occurredAt: '2026-12-03T17:00:00Z' }).intent, 'sample_list_request');
  // Mixed or negative replies stay with the owner.
  for (const text of ['Yes but how much does this cost?', 'Not interested', 'unsubscribe']) {
    assert.notEqual(classifyScaleLabReply({ text, context, occurredAt: '2026-12-03T17:00:00Z' }).intent, 'sample_list_request', text);
  }
});

// ── reply trigger ────────────────────────────────────────────────────────────
function eventsStore() {
  const events = new Map();
  return { events,
    async getEvent(id) { return events.get(id) || null; },
    async logEvent(event) {
      if (!events.has(event.eventId)) events.set(event.eventId, { event_id: event.eventId, kind: event.kind, action_id: event.actionId, lead_id: event.leadId,
        thread_id: event.threadId || null, mailbox_id: event.mailboxId || null, gmail_draft_id: null, detail: event.detail || {}, occurred_at: event.occurredAt });
      return events.get(event.eventId);
    },
    async updateEvent(id, patch) { const row = { ...events.get(id), ...patch }; events.set(id, row); return row; },
  };
}
function samplesStore() {
  const rows = new Map();
  return { rows,
    async save({ sampleId, leadId, actionId, trigger, sample: built, mailboxId, threadId }) {
      const row = { sample_id: sampleId, client_id: 'scalelab', lead_id: leadId, action_id: actionId || null, trigger, status: built.status === 'ready' ? 'built' : 'failed',
        reason: built.status === 'ready' ? null : built.reason, row_count: built.status === 'ready' ? built.rowCount : 0, rows: built.rows || [],
        filename: built.filename || null, pdf_base64: built.pdf ? built.pdf.toString('base64') : null, pdf_sha256: built.pdf ? sha256(built.pdf) : null,
        data_freshness: built.freshness || null, mailbox_id: mailboxId || null, thread_id: threadId || null, gmail_draft_id: null, created_at: NOW.toISOString() };
      rows.set(sampleId, row); return row;
    },
    async markDrafted(sampleId, patch) { const row = rows.get(sampleId); Object.assign(row, { status: 'drafted', gmail_draft_id: patch.gmailDraftId }); return row; },
    async get(sampleId) { return rows.get(sampleId) || null; },
    async listForLead(leadId) { return [...rows.values()].filter(row => row.lead_id === leadId); },
  };
}
const ACTION_ID = 'b'.repeat(64);
const action = (extra = {}) => ({ id: ACTION_ID, leadId: TX_LEAD.id, messageId: 'in-1', mailboxId: 'box1', step: 'complete',
  verdict: { intent: 'sample_list_request', confidence: 'high', reason: 'affirmed_sample_list_offer' }, receivedAt: new Date(NOW.getTime() - 60000).toISOString(), ...extra });
const inbound = { threadId: 'T1', subject: 'San Antonio renewals', rfcMessageId: '<in-1@agency.example>', text: 'Yes, send them over' };
// The production footer, with an invented mailing address.
const IDENTITY = { companyName: 'ScaleLabAi', website: 'scalelabai.ca', mailingAddress: '100 Example Street, Suite 2, Springfield, IL 62701' };
const appendFooter = text => appendStaffingComplianceFooter(text, IDENTITY, { includeWebsite: false });

function triggerDeps({ build, draftId = 'draft-1' } = {}) {
  const calls = { drafts: [], timeline: [], alerts: [], order: [] };
  const samples = samplesStore();
  const save = samples.save.bind(samples);
  samples.save = async args => { calls.order.push('save'); return save(args); };
  return { calls, samples, events: eventsStore(),
    deps: (events = eventsStore()) => ({ events, samples,
      build: build || (async (lead, at) => sample.buildInsuranceSample({ lead, now: at, deps: { socrata: fakeSocrata({ tx: Array.from({ length: 12 }, (_, i) => txRow(i + 1)) }) } })),
      createDraft: async draft => { calls.order.push('draft'); calls.drafts.push(draft); return { id: draftId, inbox: 'deins@box1.example' }; },
      publishTask: async event => { calls.timeline.push(event); }, appendFooter,
      alertOwner: async alert => { calls.alerts.push(alert); } }) };
}

test('S13. a sample request drafts the reply in-thread with the PDF, logs the timeline and alerts "ready"; nothing is sent', async () => {
  const t = triggerDeps();
  const events = eventsStore();
  const result = await sampleFlow.draftInsuranceSampleForAction({ action: action(), inbound, lead: TX_LEAD, suppressedEmails: new Set(), now: NOW, deps: t.deps(events) });
  assert.equal(result.status, 'drafted');
  assert.deepEqual(t.calls.order, ['save', 'draft'], 'the PDF is stored before the draft is created');
  const [draft] = t.calls.drafts;
  assert.equal(draft.inbound.threadId, 'T1');
  assert.equal(draft.mailboxId, 'box1', 'the inbox that received the reply');
  assert.equal(draft.subject, 'Re: San Antonio renewals');
  assert.ok(draft.body.startsWith('Here you go, Pat: 12 San Antonio employers renewing in the next few months. Which of these look like the kind of accounts you want more of?\n\nDeins'));
  assert.equal(staffingComplianceError(draft.body), null, 'the normal footer rules apply');
  assert.equal(draft.attachments.length, 1);
  assert.equal(draft.attachments[0].contentType, 'application/pdf');
  assert.equal(draft.attachments[0].filename, 'ScaleLab-AI-sample-San-Antonio-TX-renewals.pdf');
  assert.equal((await PDFDocument.load(draft.attachments[0].content)).getPageCount(), 1);
  // Timeline: date, row count, data freshness, file reference.
  const [event] = t.calls.timeline;
  assert.equal(event.eventType, 'insurance_sample_list_generated');
  assert.equal(event.leadId, `CE-${TX_LEAD.id}`);
  const meta = JSON.parse(event.metadata);
  assert.deepEqual([meta.rows, meta.dataFreshness, meta.pulledOn, meta.file, meta.gmailDraftId, meta.autoSendAllowed, meta.trigger],
    [12, '2026-11-02', '2026-12-03', `insurance_sample_lists/${result.sampleId}`, 'draft-1', false, 'reply']);
  assert.match(event.content, /^12 employers, San Antonio, TX\. Data: Texas Department of Insurance data updated 2026-11-02, pulled 2026-12-03\. File: ScaleLab-AI-sample-San-Antonio-TX-renewals\.pdf/);
  // The owner alert.
  assert.deepEqual(t.calls.alerts.map(a => [a.status, a.text]), [['ready', 'Sample list ready for Fixture Risk Advisors. Draft in Gmail.']]);
  // The claim marks the draft as never auto-sendable.
  const claim = [...events.events.values()].find(row => row.kind === 'drafted');
  assert.deepEqual([claim.detail.campaign, claim.detail.autoSendAllowed, claim.detail.status, claim.gmail_draft_id], ['insurance_campaign_1', false, 'ready', 'draft-1']);
  assert.equal(t.samples.rows.get(result.sampleId).status, 'drafted');
  // Run again (a second pass over the same reply): no second draft, no second alert.
  const again = await sampleFlow.draftInsuranceSampleForAction({ action: action(), inbound, lead: TX_LEAD, suppressedEmails: new Set(), now: NOW, deps: t.deps(events) });
  assert.equal(again.status, 'existing');
  assert.equal(t.calls.drafts.length, 1);
  assert.equal(t.calls.alerts.length, 1);
  // Auto-send never touches an insurance draft, even with auto-send on.
  let delivered = 0;
  const auto = await autoSendReadyDrafts({ events: [...events.events.values()], env: { SCALELAB_SAMPLE_LIST_AUTOSEND: 'true' }, now: new Date(NOW.getTime() + 86400000),
    deps: { store: events, deliver: async () => { delivered += 1; } } });
  assert.deepEqual([auto.length, delivered], [0, 0]);
});

test('S14. fewer than 8 employers or a failed build: no draft, the owner is told why', async () => {
  const t = triggerDeps({ build: async (lead, at) => sample.buildInsuranceSample({ lead, now: at, deps: { socrata: fakeSocrata({ tx: [txRow(1), txRow(2), txRow(3)], txMetro: [txRow(4)] }) } }) });
  const events = eventsStore();
  const result = await sampleFlow.draftInsuranceSampleForAction({ action: action(), inbound, lead: TX_LEAD, suppressedEmails: new Set(), now: NOW, deps: t.deps(events) });
  assert.equal(result.status, 'review');
  assert.equal(t.calls.drafts.length, 0);
  assert.equal(t.calls.alerts.length, 1);
  assert.equal(t.calls.alerts[0].status, 'failed');
  assert.match(t.calls.alerts[0].text, /^Sample request from Fixture Risk Advisors: couldn't build the list, only \d employers? renewing/);
  assert.equal([...t.samples.rows.values()][0].status, 'failed');
  const review = [...events.events.values()].find(row => row.kind === 'review');
  assert.equal(review.detail.campaign, 'insurance_campaign_1');
  // An outage is the same: no draft, an alert with the reason.
  const down = triggerDeps({ build: async () => ({ status: 'failed', reason: 'the state data did not answer' }) });
  await sampleFlow.draftInsuranceSampleForAction({ action: action(), inbound, lead: TX_LEAD, suppressedEmails: new Set(), now: NOW, deps: down.deps() });
  assert.equal(down.calls.drafts.length, 0);
  assert.equal(down.calls.alerts[0].text, "Sample request from Fixture Risk Advisors: couldn't build the list, the state data did not answer");
});

test('S15. suppressed, stale or uncertain requests never draft', async () => {
  let built = 0;
  const counting = async () => { built += 1; return { status: 'failed', reason: 'x' }; };
  const suppressed = triggerDeps({ build: counting });
  const off = await sampleFlow.draftInsuranceSampleForAction({ action: action(), inbound, lead: { ...TX_LEAD, notes: '[REPLY: Unsubscribed]' }, suppressedEmails: new Set(), now: NOW, deps: suppressed.deps() });
  assert.equal(off.status, 'review');
  const listed = await sampleFlow.draftInsuranceSampleForAction({ action: action(), inbound, lead: TX_LEAD, suppressedEmails: new Set([TX_LEAD.email]), now: NOW, deps: suppressed.deps() });
  assert.equal(listed.status, 'review');
  const old = await sampleFlow.draftInsuranceSampleForAction({ action: action({ receivedAt: new Date(NOW.getTime() - 4 * 86400000).toISOString() }), inbound, lead: TX_LEAD, suppressedEmails: new Set(), now: NOW, deps: suppressed.deps() });
  assert.equal(old.reason, 'the request is more than 3 days old');
  assert.equal(built, 0);
  assert.equal(suppressed.calls.drafts.length, 0);
  // A claim whose draft id was never saved: review, never a second draft.
  const t = triggerDeps();
  const events = eventsStore();
  await events.logEvent({ kind: 'drafted', eventId: eventIds(ACTION_ID).draft, actionId: ACTION_ID, leadId: TX_LEAD.id,
    detail: { status: 'claimed', claimId: 'x' }, occurredAt: new Date(NOW.getTime() - 20 * 60000).toISOString() });
  const uncertain = await sampleFlow.draftInsuranceSampleForAction({ action: action(), inbound, lead: TX_LEAD, suppressedEmails: new Set(), now: NOW, deps: t.deps(events) });
  assert.equal(uncertain.status, 'review');
  assert.equal(t.calls.drafts.length, 0);
  // Not an insurance lead: skipped.
  const staffingLead = { id: TX_LEAD.id, clientId: 'scalelab', company: 'Example Staffing', email: 'a@b.example', campaign_notes: '{}' };
  assert.equal((await sampleFlow.draftInsuranceSampleForAction({ action: action(), inbound, lead: staffingLead, suppressedEmails: new Set(), now: NOW, deps: t.deps() })).reason, 'not_insurance');
});

test('S16. the sample-list pass hands an insurance request to the insurance flow when it is wired, never to the staffing list', async () => {
  const seen = [];
  const out = await draftSampleListForAction({ action: action(), inbound, lead: TX_LEAD, suppressedEmails: new Set(), now: NOW,
    deps: { store: eventsStore(), insuranceSample: async args => { seen.push(args.lead.id); return { status: 'drafted' }; },
      recheck: async () => { throw new Error('the staffing list must not run'); }, createDraft: async () => { throw new Error('no staffing draft'); },
      notify: async () => {}, publishTask: async () => {}, appendFooter } });
  assert.equal(out.status, 'drafted');
  assert.deepEqual(seen, [TX_LEAD.id]);
});

// ── owner alert: one SMS, quiet hours ────────────────────────────────────────
function memoryQueue() {
  const rows = new Map();
  return { rows,
    async get(id) { return rows.get(id) || null; },
    async enqueue(row) { if (!rows.has(row.action_id)) rows.set(row.action_id, { status: 'pending', alert_attempts: 0, draft_text: null, ...row }); return rows.get(row.action_id); },
    async listAlertsDue(now) { return [...rows.values()].filter(r => ['pending', 'queued'].includes(r.alert_status) && (!r.alert_send_after || Date.parse(r.alert_send_after) <= now.getTime())); },
    async transition(id, expect, patch) {
      const row = rows.get(id);
      if (!row || Object.entries(expect).some(([k, v]) => (row[k] ?? null) !== v)) return null;
      Object.assign(row, patch); return { ...row };
    },
  };
}
const routed = (at = NOW) => ({ action_id: ACTION_ID, mode: 'apply', step: 'complete', lead_id: TX_LEAD.id, message_id: 'in-1', mailbox_id: 'box1',
  received_at: at.toISOString(), verdict: { intent: 'sample_list_request' } });
const threads = new Map([[ACTION_ID, { threadId: 'T1', text: 'Yes, send them over' }]]);

test('S17. the reply alert waits for the sample, then sends exactly one SMS with the sample text', async () => {
  const store = memoryQueue();
  let drafted = 0;
  await queueRoutedReplies({ records: [routed()], leads: [TX_LEAD], threads, store, now: NOW, env: ENV,
    drafter: async () => { drafted += 1; return { text: 'placeholder' }; } });
  const row = store.rows.get(ACTION_ID);
  assert.equal(row.alert_detail.awaiting, 'insurance_sample');
  assert.equal(Date.parse(row.alert_send_after), NOW.getTime() + SAMPLE_ALERT_HOLD_MS);
  assert.equal(drafted, 0, 'no placeholder draft: the Gmail draft with the PDF is the reply');
  const texts = [];
  const sendSms = async text => { texts.push(text); return { sent: true, id: 'sms-1' }; };
  await dispatchDueAlerts({ store, sendSms, notify: async () => ({ sent: false }), now: NOW, env: ENV });
  assert.equal(texts.length, 0, 'held while the sample builds');
  const set = await setSampleAlert({ store, action: { id: ACTION_ID }, lead: TX_LEAD, text: sample.readySms('Fixture Risk Advisors'), status: 'ready', now: NOW, env: ENV });
  assert.equal(set.status, 'queued');
  await dispatchDueAlerts({ store, sendSms, notify: async () => ({ sent: false }), now: NOW, env: ENV });
  await dispatchDueAlerts({ store, sendSms, notify: async () => ({ sent: false }), now: NOW, env: ENV });
  assert.deepEqual(texts, ['Sample list ready for Fixture Risk Advisors. Draft in Gmail.']);
  assert.equal(store.rows.get(ACTION_ID).alert_status, 'sent');
  // After the alert went out, a later sample result does not text again.
  assert.equal((await setSampleAlert({ store, action: { id: ACTION_ID }, lead: TX_LEAD, text: 'x', status: 'ready', now: NOW, env: ENV })).status, 'already_alerted');
  // With the flag off the alert is ordinary (no hold).
  const plain = memoryQueue();
  await queueRoutedReplies({ records: [routed()], leads: [TX_LEAD], threads, store: plain, now: NOW, env: { ...ENV, INSURANCE_SAMPLE_LIST_ENABLED: 'false' } });
  assert.equal(plain.rows.get(ACTION_ID).alert_send_after, NOW.toISOString());
});

test('S18. quiet hours: a sample finished at 22:30 texts at 06:00 business time, not before', async () => {
  const store = memoryQueue();
  await queueRoutedReplies({ records: [routed(NIGHT)], leads: [TX_LEAD], threads, store, now: NIGHT, env: ENV });
  await setSampleAlert({ store, action: { id: ACTION_ID }, lead: TX_LEAD, text: sample.readySms('Fixture Risk Advisors'), status: 'ready', now: NIGHT, env: ENV });
  assert.equal(store.rows.get(ACTION_ID).alert_send_after, SIX_AM.toISOString());
  const texts = [];
  const sendSms = async text => { texts.push(text); return { sent: true }; };
  await dispatchDueAlerts({ store, sendSms, notify: async () => ({ sent: false }), now: NIGHT, env: ENV });
  assert.equal(texts.length, 0);
  await dispatchDueAlerts({ store, sendSms, notify: async () => ({ sent: false }), now: new Date(SIX_AM.getTime() + 30000), env: ENV });
  assert.deepEqual(texts, ['Sample list ready for Fixture Risk Advisors. Draft in Gmail.']);
  // Without a routed row (e.g. the queue row was never written) the sample alert is added on its own.
  const empty = memoryQueue();
  const added = await setSampleAlert({ store: empty, action: { id: 'c'.repeat(64), leadId: TX_LEAD.id, messageId: 'in-2', mailboxId: 'box1', threadId: 'T2' },
    lead: TX_LEAD, text: sample.failedSms('Fixture Risk Advisors', 'GetLeads did not answer'), status: 'failed', now: NOW, env: ENV });
  assert.equal(added.status, 'queued');
  assert.equal(empty.rows.get('c'.repeat(64)).alert_detail.sample.text, "Sample request from Fixture Risk Advisors: couldn't build the list, GetLeads did not answer");
});

// ── the draft's MIME ─────────────────────────────────────────────────────────
test('S19. the Gmail draft is multipart/mixed with the PDF; headers are validated; replies thread by In-Reply-To', () => {
  const pdf = Buffer.from('%PDF-1.7\nfixture\n%%EOF');
  const raw = buildDraftRawWithAttachments({ fromEmail: 'deins@box1.example', fromName: 'Deins Ulmanis', to: 'pat@agency.example', subject: 'Re: San Antonio renewals',
    body: 'Here you go, Pat.', inReplyTo: '<in-1@agency.example>', references: '<in-1@agency.example>',
    attachments: [{ filename: 'ScaleLab-AI-sample-San-Antonio-TX-renewals.pdf', contentType: 'application/pdf', content: pdf }] });
  const mime = Buffer.from(raw, 'base64url').toString('utf8');
  assert.match(mime, /^From: Deins Ulmanis <deins@box1\.example>\r\n/m);
  assert.match(mime, /^To: pat@agency\.example\r?$/m);
  assert.match(mime, /^In-Reply-To: <in-1@agency\.example>\r?$/m);
  assert.match(mime, /Content-Type: multipart\/mixed; boundary=/);
  assert.match(mime, /Content-Type: application\/pdf; name="ScaleLab-AI-sample-San-Antonio-TX-renewals\.pdf"/);
  assert.match(mime, /Content-Disposition: attachment; filename="ScaleLab-AI-sample-San-Antonio-TX-renewals\.pdf"/);
  assert.ok(mime.includes(pdf.toString('base64')));
  const fresh = Buffer.from(buildDraftRawWithAttachments({ fromEmail: 'deins@box1.example', fromName: 'Deins', to: 'pat@agency.example', subject: 'S', body: 'B',
    attachments: [{ filename: 'a.pdf', contentType: 'application/pdf', content: pdf }] }), 'base64url').toString('utf8');
  assert.doesNotMatch(fresh, /In-Reply-To/);
  const base = { fromEmail: 'deins@box1.example', fromName: 'Deins', to: 'pat@agency.example', subject: 'S', body: 'B' };
  assert.throws(() => buildDraftRawWithAttachments({ ...base, subject: 'S\r\nBcc: x@evil.example', attachments: [] }));
  assert.throws(() => buildDraftRawWithAttachments({ ...base, to: 'not an address', attachments: [] }));
  assert.throws(() => buildDraftRawWithAttachments({ ...base, attachments: [{ filename: '../x.pdf', contentType: 'application/pdf', content: pdf }] }));
  assert.throws(() => buildDraftRawWithAttachments({ ...base, attachments: [{ filename: 'x.exe', contentType: 'application/octet-stream', content: pdf }] }));
});

// ── dashboard button and download ────────────────────────────────────────────
function fakeApp() {
  const routes = new Map();
  const add = method => (path, _auth, handler) => routes.set(`${method} ${path}`, handler);
  return { routes, post: add('POST'), get: add('GET') };
}
function fakeRes() {
  const res = { statusCode: 200, headers: {}, body: null };
  res.status = code => { res.statusCode = code; return res; };
  res.json = body => { res.body = body; return res; };
  res.setHeader = (name, value) => { res.headers[name] = value; };
  res.send = body => { res.body = body; return res; };
  return res;
}
const replyActivity = (extra = {}) => ({ eventId: 'gmail-reply:in-1', sourceLeadId: TX_LEAD.id, occurredAt: '2026-12-03T17:00:00Z', subject: 'Re: San Antonio renewals',
  metadata: JSON.stringify({ gmailThreadId: 'T1', senderInboxId: 'box1', rfcMessageId: '<in-1@agency.example>', clientId: 'scalelab' }), ...extra });

function buttonDeps({ lead = TX_LEAD, activities = [replyActivity()], suppressed = new Set(), samples = samplesStore(), storage = true, build } = {}) {
  const calls = { drafts: [], timeline: [], invalidated: 0, builds: 0 };
  return { calls, samples, deps: {
    readLead: async id => (id === lead.id ? { ok: true, lead } : { ok: false, reason: 'lead not found in Supabase' }),
    readSuppression: async () => suppressed, readActivities: async () => activities,
    senders: () => [{ id: 'box1', email: 'deins@box1.example' }, { id: 'primary', email: 'deins@primary.example' }],
    gmailFor: inboxId => ({ sender: { id: inboxId, email: `deins@${inboxId}.example`, fromName: 'Deins Ulmanis' },
      gmail: { users: { drafts: { create: async request => { calls.drafts.push({ inboxId, request }); return { data: { id: `draft-${calls.drafts.length}` } }; } } } } }),
    samples: () => { if (!storage) throw new Error('insurance sample database unavailable'); return samples; },
    // The fixture rows are dated from NOW, so the fake build uses that clock, not the route's wall clock.
    build: build || (async l => { calls.builds += 1; return sample.buildInsuranceSample({ lead: l, now: NOW, deps: { socrata: fakeSocrata({ tx: Array.from({ length: 10 }, (_, i) => txRow(i + 1)) }) } }); }),
    appendFooter, recordActivity: async event => { calls.timeline.push(event); }, afterWrite: () => { calls.invalidated += 1; },
  } };
}
async function press(deps, leadId = TX_LEAD.id) {
  const app = fakeApp();
  route.registerInsuranceSampleRoutes(app, null, deps);
  const res = fakeRes();
  await app.routes.get('POST /api/insurance/campaign-1/leads/:leadId/sample')({ params: { leadId } }, res);
  return { res, app };
}

test('S20. "Generate sample" drafts in the lead\'s reply thread from the receiving inbox, with the PDF, and links the download', async () => {
  const b = buttonDeps();
  const { res, app } = await press(b.deps);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.status, 'drafted');
  assert.equal(res.body.rows, 10);
  assert.equal(res.body.downloadUrl, `/api/insurance/campaign-1/samples/${res.body.sampleId}/pdf`);
  assert.equal(b.calls.drafts.length, 1);
  const { inboxId, request } = b.calls.drafts[0];
  assert.equal(inboxId, 'box1');
  assert.equal(request.requestBody.message.threadId, 'T1');
  const mime = Buffer.from(request.requestBody.message.raw, 'base64url').toString('utf8');
  assert.match(mime, /^To: pat@fixtureriskadvisors\.com\r?$/m);
  assert.match(mime, /^Subject: Re: San Antonio renewals\r?$/m);
  assert.match(mime, /^In-Reply-To: <in-1@agency\.example>\r?$/m);
  assert.match(mime, /application\/pdf; name="ScaleLab-AI-sample-San-Antonio-TX-renewals\.pdf"/);
  assert.equal(b.calls.timeline.length, 1);
  assert.equal(JSON.parse(b.calls.timeline[0].metadata).trigger, 'button');
  assert.equal(b.calls.invalidated, 1);
  // The download serves the stored PDF.
  const dl = fakeRes();
  await app.routes.get('GET /api/insurance/campaign-1/samples/:sampleId/pdf')({ params: { sampleId: res.body.sampleId } }, dl);
  assert.equal(dl.headers['Content-Type'], 'application/pdf');
  assert.match(dl.headers['Content-Disposition'], /^inline; filename="ScaleLab-AI-sample-San-Antonio-TX-renewals\.pdf"$/);
  assert.equal(dl.headers['Cache-Control'], 'private, no-store');
  assert.equal((await PDFDocument.load(dl.body)).getPageCount(), 1);
  // A tampered copy is refused; an unknown or malformed id is a 404.
  b.samples.rows.get(res.body.sampleId).pdf_base64 = Buffer.from('%PDF-1.7 tampered').toString('base64');
  const bad = fakeRes();
  await app.routes.get('GET /api/insurance/campaign-1/samples/:sampleId/pdf')({ params: { sampleId: res.body.sampleId } }, bad);
  assert.equal(bad.statusCode, 500);
  for (const sampleId of ['../../etc', '00000000-0000-0000-0000-000000000000']) {
    const missing = fakeRes();
    await app.routes.get('GET /api/insurance/campaign-1/samples/:sampleId/pdf')({ params: { sampleId } }, missing);
    assert.equal(missing.statusCode, 404);
  }
  // The lead's sample history.
  const history = fakeRes();
  await app.routes.get('GET /api/insurance/campaign-1/leads/:leadId/samples')({ params: { leadId: TX_LEAD.id } }, history);
  assert.equal(history.body.samples.length, 1);
  assert.equal(history.body.samples[0].drafted, true);
});

test('S21. the button refuses other campaigns and suppressed leads, builds nothing without storage, and never double-builds', async () => {
  const staffing = { id: 'lead-x', clientId: 'scalelab', company: 'Example Staffing', email: 'a@b.example', campaign: 'Industrial Campaign 3', campaign_notes: '{}' };
  const other = buttonDeps({ lead: staffing });
  assert.equal((await press(other.deps, 'lead-x')).res.statusCode, 422);
  const managed = buttonDeps({ lead: { ...TX_LEAD, clientId: 'jole' } });
  assert.equal((await press(managed.deps)).res.statusCode, 422);
  const suppressed = buttonDeps({ suppressed: new Set([TX_LEAD.email]) });
  const refused = await press(suppressed.deps);
  assert.equal(refused.res.statusCode, 422);
  assert.equal(suppressed.calls.builds, 0);
  const noStorage = buttonDeps({ storage: false });
  assert.equal((await press(noStorage.deps)).res.statusCode, 503);
  assert.equal(noStorage.calls.builds, 0);
  assert.equal((await press(buttonDeps().deps, 'missing')).res.statusCode, 404);
  // Two taps at once: the second is refused while the first builds.
  let release;
  const slow = buttonDeps({ build: () => new Promise(resolve => { release = () => resolve({ status: 'failed', reason: 'x' }); }) });
  const app = fakeApp();
  route.registerInsuranceSampleRoutes(app, null, slow.deps);
  const handler = app.routes.get('POST /api/insurance/campaign-1/leads/:leadId/sample');
  const first = fakeRes(); const second = fakeRes();
  const running = handler({ params: { leadId: TX_LEAD.id } }, first);
  await new Promise(resolve => setImmediate(resolve));
  await handler({ params: { leadId: TX_LEAD.id } }, second);
  assert.equal(second.statusCode, 409);
  release();
  await running;
  assert.equal(first.body.status, 'failed');
  assert.equal(slow.calls.drafts.length, 0, 'a failed build drafts nothing');
});

test('S22. no reply thread: the draft goes from the lead\'s own inbox as a new thread; no inbox at all: the PDF only', async () => {
  const fresh = buttonDeps({ lead: { ...TX_LEAD, senderInboxId: 'primary' }, activities: [] });
  const { res } = await press(fresh.deps);
  assert.equal(res.body.status, 'drafted');
  assert.equal(fresh.calls.drafts[0].inboxId, 'primary');
  assert.equal(fresh.calls.drafts[0].request.requestBody.message.threadId, undefined);
  assert.match(Buffer.from(fresh.calls.drafts[0].request.requestBody.message.raw, 'base64url').toString('utf8'), /^Subject: San Antonio, TX employers renewing soon\r?$/m);
  const none = buttonDeps({ lead: { ...TX_LEAD, senderInboxId: '' }, activities: [] });
  const built = await press(none.deps);
  assert.equal(built.res.body.status, 'built');
  assert.equal(none.calls.drafts.length, 0);
  assert.ok(built.res.body.downloadUrl);
  // The latest ScaleLab reply wins; another client's reply is ignored; a thread is kept only with its own inbox.
  const thread = route.latestReplyThread([replyActivity(), replyActivity({ eventId: 'gmail-reply:in-2', occurredAt: '2026-12-03T18:00:00Z',
    metadata: JSON.stringify({ gmailThreadId: 'T2', senderInboxId: 'box1', clientId: 'scalelab' }) }),
  replyActivity({ eventId: 'gmail-reply:in-3', occurredAt: '2026-12-03T19:00:00Z', metadata: JSON.stringify({ gmailThreadId: 'T9', senderInboxId: 'box1', clientId: 'jole' }) })], TX_LEAD.id);
  assert.equal(thread.threadId, 'T2');
  const moved = route.pickSender({ thread: { threadId: 'T1', mailboxId: 'gone' }, lead: { senderInboxId: 'primary' }, senders: [{ id: 'primary' }] });
  assert.deepEqual([moved.sender.id, moved.thread], ['primary', null]);
});

test('S23. the sample store refuses to start without the database and stores a failed sample without a PDF', async () => {
  assert.throws(() => createInsuranceSampleStore({ env: {} }), /insurance sample database unavailable/);
  const sent = [];
  const store = createInsuranceSampleStore({ env: { SUPABASE_URL: 'https://db.example', SUPABASE_SECRET_KEY: 'k', SUPABASE_OUTREACH_MODE: 'shadow' },
    fetchImpl: async (url, init) => { sent.push({ url, init }); return { ok: true, json: async () => [{ sample_id: JSON.parse(init.body).sample_id }] }; } });
  const id = '11111111-2222-3333-4444-555555555555';
  await store.save({ sampleId: id, leadId: TX_LEAD.id, trigger: 'reply', sample: { status: 'failed', reason: 'only 3 employers', hook: 'renewal_list_tx' } });
  const row = JSON.parse(sent[0].init.body);
  assert.deepEqual([row.status, row.pdf_base64, row.row_count, row.reason, row.client_id], ['failed', null, 0, 'only 3 employers', 'scalelab']);
  assert.match(sent[0].url, /\/rest\/v1\/insurance_sample_lists\?/);
});

test('S24. the dashboard: "Generate sample" lives beside the lead drawer (whose code is unchanged), only for Insurance Campaign 1 leads', () => {
  const html = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'public', 'index.html'), 'utf8');
  const fn = name => { const start = html.indexOf(`function ${name}(`); return html.slice(start, html.indexOf('\n}\n', start) + 2); };
  assert.match(fn('isInsuranceCampaign1Lead'), /insuranceCopyState \|\| campaign === 'Insurance Campaign 1' \|\| campaign === 'insurance_campaign_1'/);
  assert.match(fn('renderCeSample'), /if \(!isInsuranceCampaign1Lead\(lead\)\) \{ wrap\.hidden = true; return; \}/);
  assert.match(fn('renderCeSample'), />\$\{state\.busy \? 'Building sample…' : 'Generate sample'\}</);
  assert.match(fn('renderCeSample'), /Download the PDF/);
  const generate = fn('generateCeSample');
  assert.match(generate, /if \(!confirm\(/, 'one tap asks first; nothing is sent either way');
  assert.match(generate, /fetch\(`\/api\/insurance\/campaign-1\/leads\/\$\{encodeURIComponent\(id\)\}\/sample`, \{ method: 'POST'/);
  assert.match(html, /insurance_sample_list_generated: 'Sample list generated'/);
  assert.match(html, /@media \(max-width: 768px\) \{\n    \.ce-sample-btn \{ width: 100%; min-height: 48px;/);
  // The drawer's own functions never call it (they stay byte-identical; client-conversation-drawer.test.js).
  assert.doesNotMatch(fn('openCeDetail'), /Sample/);
});
