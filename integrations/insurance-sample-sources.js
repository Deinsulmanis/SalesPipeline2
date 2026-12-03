'use strict';
// Insurance Campaign 1 sample lists: the employer data behind each hook.
//  - renewal_list_tx: Texas TDI-DWC workers' comp coverage data (data.texas.gov c4xz-httr)
//  - renewal_list_or: Oregon DCBS active workers' comp employers (data.oregon.gov q9zj-c8r2)
//  - hiring_growth:   GetLeads job postings (free jobs budget) + company headcount growth (plan credits)
// Both state datasets are queried on demand with filtered SoQL (a few hundred rows,
// never a bulk download) and carry the dataset's own "rows updated" date as the
// freshness date. Company level only: no employer staff names, emails or phones
// are read or returned (the Oregon phone fields are never selected).
// Fail closed: a source error throws a coded error; the caller drafts nothing.
const { BUSINESS_TIMEZONE } = require('./business-clock');
const { JOB_FUNCTIONS } = require('./getleads-jobs');
const { STATE_NAMES } = require('./scalelab-sample-list');

const DAY_MS = 86400000;
const WINDOW_DAYS = Object.freeze([60, 120]);
const MIN_ROWS = 8;
const TARGET_ROWS = 10;
const MAX_ROWS = 15;
const TX_PREMIUM_MIN = 25000;
// Texas carries no headcount. A standard premium above this is left out as a
// likely employer of more than 1,000 staff (industrial rates put 1,000 staff
// well above it).
const TX_PREMIUM_MAX = 1000000;
const OR_EMPLOYEE_BANDS = Object.freeze(['11-49', '50-99', '100-499']);
const OR_BAND_RANK = Object.freeze({ '100-499': 3, '50-99': 2, '11-49': 1 });
const REQUEST_TIMEOUT_MS = 20000;
const META_CACHE_MS = 6 * 60 * 60 * 1000;

const SOURCES = Object.freeze({
  tx: Object.freeze({ key: 'tx', state: 'TX', base: 'https://data.texas.gov', id: 'c4xz-httr',
    label: 'Texas Department of Insurance' }),
  or: Object.freeze({ key: 'or', state: 'OR', base: 'https://data.oregon.gov', id: 'q9zj-c8r2',
    label: 'State of Oregon' }),
});

function codedError(code, message) {
  const error = new Error(message || code);
  error.code = code;
  return error;
}

// ---------------------------------------------------------------------------
// Dates on the business clock (US Pacific).

function businessDate(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: BUSINESS_TIMEZONE, year: 'numeric', month: '2-digit', day: '2-digit' })
    .formatToParts(new Date(now));
  const get = type => parts.find(part => part.type === type).value;
  return `${get('year')}-${get('month')}-${get('day')}`;
}

const addDays = (isoDate, days) => new Date(Date.parse(`${isoDate}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);

/** Policies expiring 60 to 120 days after today (business clock). */
function renewalWindow(now = new Date()) {
  const today = businessDate(now);
  return { today, from: addDays(today, WINDOW_DAYS[0]), to: addDays(today, WINDOW_DAYS[1]) };
}

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const monthYear = iso => {
  const [year, month] = String(iso || '').slice(0, 10).split('-');
  return MONTHS[Number(month) - 1] ? `${MONTHS[Number(month) - 1]} ${year}` : '';
};
const longDate = iso => {
  const [year, month, day] = String(iso || '').slice(0, 10).split('-');
  return MONTHS[Number(month) - 1] ? `${MONTHS[Number(month) - 1]} ${Number(day)}, ${year}` : '';
};

// ---------------------------------------------------------------------------
// Names: company level only.

const KEEP_UPPER = new Set(['LLC', 'LP', 'LLP', 'LTD', 'USA', 'US', 'II', 'III', 'IV', 'HVAC', 'CNC', 'PLLC', 'L.P.', 'L.L.C.', 'PC', 'SAIF', 'AIU']);
// Short real words are title-cased; other 1-3 letter tokens are initials (R&S, AAA, TRP).
const SHORT_WORDS = new Set(['THE', 'AND', 'OF', 'CO', 'INC', 'IN', 'ON', 'AT', 'TO', 'BY', 'FOR', 'NEW', 'OLD', 'ALL', 'ONE', 'TWO', 'BIG',
  'TOP', 'SUN', 'AIR', 'OIL', 'GAS', 'BAY', 'RED', 'ACE', 'PRO', 'MAX', 'HUB', 'KEY', 'WAY', 'OAK', 'ELM', 'FOX', 'GO', 'MY', 'A', 'AN',
  'OR', 'DE', 'LA', 'EL', 'LOS', 'SAN', 'RIO', 'TRI', 'BAR', 'CAR', 'SKY', 'ICE', 'DRY', 'HOT', 'ART', 'LAB', 'TEC', 'MID', 'SUR', 'NOW', 'WAY']);

function titleCase(name) {
  const text = String(name || '').replace(/\s+/g, ' ').trim();
  if (/[a-z]/.test(text)) return text;   // already mixed case: printed as typed
  return text.split(' ').map(word => {
    const up = word.toUpperCase();
    if (KEEP_UPPER.has(up.replace(/,$/, ''))) return word.replace(/,$/, '') === word ? up : `${up.replace(/,$/, '')},`;
    if (/^[A-Z&]{1,3}$/.test(up) && !SHORT_WORDS.has(up)) return up;
    return up.replace(/[A-Z][A-Z']*/g, part => part.charAt(0) + part.slice(1).toLowerCase());
  }).join(' ').replace(/\bCo\b/g, 'Co');
}

// The Texas dataset cuts employer names at about 35 characters: a cut-off last word is dropped.
const untruncate = (name, limit) => {
  const text = String(name || '').trim();
  return text.length >= limit && text.includes(' ') ? text.slice(0, text.lastIndexOf(' ')) : text;
};
// Carrier names: the legal suffix goes ("Texas Mutual Insurance Company" -> "Texas Mutual").
// A name left generic or empty by the cut ("Indemnity", a truncated "Insurance Company Of The")
// is not printed at all.
const CARRIER_CUT = /[\s,]+(?:INSURANCE|INSURANC|INSURAN|INSURA|INSUR|INSU|INS|ASSURANCE|COMPANY|COMPAN|COMP|CO|CORPORATION|CORPORATI|CORP|INC|ASSOCIATION|ASSN|EXCHANGE)\b.*$/i;
const GENERIC_CARRIER = /^(?:indemnity|fire|technology|general|national|american|casualty|insurance|mutual|employers|security|standard|continental|the|of)$/i;
function carrierName(raw) {
  let text = String(raw || '').replace(/\s+/g, ' ').trim().replace(/[,.]+$/, '');
  if (text.length >= 29) text = untruncate(text, 29).replace(/[,.]+$/, '');
  const cut = text.replace(CARRIER_CUT, '').replace(/[\s,&]+$/, '').trim();
  if (!cut || GENERIC_CARRIER.test(cut) || /^(?:insurance|ins)\b/i.test(text)) return '';
  // A two- or three-letter carrier keeps its "Insurance" ("LM Insurance").
  return titleCase(cut.length <= 3 && /\bINS/i.test(text) ? `${cut} INSURANCE` : cut);
}

// An obvious business name. A sole proprietor's own name (a person) is never shown.
const BUSINESS = /\b(?:inc|incorporated|llc|l\.l\.c|ltd|limited|corp|corporation|co|company|companies|lp|llp|pllc|group|holdings|industries|enterprises|services|systems|solutions|manufacturing|mfg|construction|constructors|contractors?|contracting|builders|transport|transportation|trucking|logistics|freight|express|lines|carriers?|warehouse|warehousing|distribution|distributors?|supply|steel|metals?|fabrication|fab|electric|electrical|mechanical|plumbing|roofing|concrete|paving|materials|products|foods?|energy|oilfield|partners|of texas|of oregon|usa|america|international|technologies|tech|works|machine|machining|tool|plastics|packaging|homes|excavation|landscaping|drilling|welding|lumber|timber|farms?|nursery|dairy)\b\.?/i;
const DBA = /\b(?:dba|d\/b\/a|t\/a)\b/i;
const isBusinessName = name => Boolean(String(name || '').trim()) && !DBA.test(name) && BUSINESS.test(name);

// Excluded employers: insurance agencies and brokers, staffing and labor
// agencies (the staffing campaign's prospects), government and public bodies.
const STAFFING = /\b(?:staffing|recruit\w*|personnel|temporary|temps?|workforce|labor (?:services|solutions|force|pool)|manpower|employment (?:services|agency|solutions)|placement|peo)\b/i;
const INSURANCE = /\b(?:insurance|insur|assurance|underwrit\w*|brokerage|brokers?|agency|agencies|benefits)\b/i;
const LEGAL_FORM = /\b(?:inc|llc|l\.l\.c|ltd|corp|corporation|co|company|lp|llp|pllc)\b\.?/i;
const GOVERNMENT = /\b(?:city of|county of|state of|town of|village of|county|school|schools|isd|independent school|district|university|college|authority|municipal|department of|dept of|government|federal|commission|board of|public works|fire (?:dept|department|rescue|protection)|police|sheriff|port of|tribe|tribal|nation)\b/i;
function excludedName(name) {
  const text = String(name || '');
  if (STAFFING.test(text)) return 'staffing';
  if (INSURANCE.test(text)) return 'insurance';
  if (GOVERNMENT.test(text) && !LEGAL_FORM.test(text)) return 'government';
  return null;
}

// ---------------------------------------------------------------------------
// Industry: NCCI governing class (Texas) or NAICS (Oregon).

const INDUSTRY = Object.freeze({
  manufacturing: 'Manufacturing', construction: 'Construction', trucking: 'Trucking', warehousing: 'Warehousing',
  wholesale: 'Wholesale', oilfield: 'Oilfield services', mining: 'Mining', logging: 'Logging and forestry',
  waste: 'Waste and recycling', other: 'Other',
});
const PREFERRED = new Set(['manufacturing', 'construction', 'trucking', 'warehousing', 'wholesale', 'oilfield', 'mining', 'logging', 'waste']);
const CONSTRUCTION_EXTRA = new Set([3724, 3726, 8227]);
const OILFIELD = new Set([6204, 6206, 6213, 6214, 6216, 6235, 6236, 6237]);
const WAREHOUSING = new Set([8291, 8292, 8293, 8304]);
const WHOLESALE_CODES = new Set([8018]);
for (let code = 8102; code <= 8116; code += 1) WHOLESALE_CODES.add(code);
for (let code = 8203; code <= 8265; code += 1) if (code !== 8227) WHOLESALE_CODES.add(code);
// Office, professional, health, education, finance and personal services: never on an industrial list.
const NON_INDUSTRIAL_CLASSES = new Set([8742, 8803, 8810, 8820, 8832, 8833, 8835, 8868, 9015, 9052, 9058, 9079, 9083, 9101, 9102]);

function classIndustry(classCode) {
  const code = Number.parseInt(String(classCode || '').trim().slice(0, 4), 10);
  if (!Number.isFinite(code)) return null;
  if (NON_INDUSTRIAL_CLASSES.has(code)) return null;
  if (CONSTRUCTION_EXTRA.has(code)) return 'construction';
  if (OILFIELD.has(code)) return 'oilfield';
  if (code >= 2000 && code <= 4999) return 'manufacturing';
  if (code >= 5000 && code <= 6999) return 'construction';
  if (code >= 7200 && code <= 7499) return 'trucking';
  if (WAREHOUSING.has(code)) return 'warehousing';
  if (WHOLESALE_CODES.has(code)) return 'wholesale';
  if (code >= 1000 && code <= 1999) return 'mining';
  if ([2702, 2709, 2710, 2714, 2731].includes(code)) return 'logging';
  if ([9403, 9500].includes(code)) return 'waste';
  return 'other';
}

function naicsIndustry(naics) {
  const code = String(naics || '').trim();
  if (!/^\d{2,6}$/.test(code)) return null;
  const two = code.slice(0, 2);
  if (code.startsWith('5613') || code.startsWith('524') || two === '92' || ['52', '53', '54', '55', '61', '62', '71', '72'].includes(two)
      || code.startsWith('812') || code.startsWith('813') || code.startsWith('814')) return null;
  if (two === '23') return 'construction';
  if (['31', '32', '33'].includes(two)) return 'manufacturing';
  if (code.startsWith('484')) return 'trucking';
  if (code.startsWith('493') || code.startsWith('492')) return 'warehousing';
  if (two === '42') return 'wholesale';
  if (code.startsWith('211') || code.startsWith('213')) return 'oilfield';
  if (two === '21') return 'mining';
  if (code.startsWith('113') || code.startsWith('1153')) return 'logging';
  if (code.startsWith('562')) return 'waste';
  return 'other';
}

const premiumBand = premium => {
  const value = Number(premium) || 0;
  if (value >= 500000) return '$500k+';
  if (value >= 250000) return '$250k to $500k';
  if (value >= 100000) return '$100k to $250k';
  if (value >= 50000) return '$50k to $100k';
  return '$25k to $50k';
};
const bandLabel = band => String(band || '').replace('-', ' to ');

// ---------------------------------------------------------------------------
// Geography.

const TX_METRO_ZIP3 = Object.freeze([
  ['Houston', ['770', '771', '772', '773', '774', '775']],
  ['Dallas-Fort Worth', ['750', '751', '752', '753', '754', '760', '761', '762']],
  ['San Antonio', ['780', '781', '782']],
  ['Austin', ['786', '787']],
  ['El Paso', ['798', '799']],
  ['Rio Grande Valley', ['785']],
  ['Corpus Christi', ['783', '784']],
  ['Beaumont', ['776', '777']],
]);

// Oregon county FIPS codes (as the dataset writes them) and the area each widens to.
const OR_COUNTIES = Object.freeze({
  1: 'Baker', 3: 'Benton', 5: 'Clackamas', 7: 'Clatsop', 9: 'Columbia', 11: 'Coos', 13: 'Crook', 15: 'Curry', 17: 'Deschutes',
  19: 'Douglas', 21: 'Gilliam', 23: 'Grant', 25: 'Harney', 27: 'Hood River', 29: 'Jackson', 31: 'Jefferson', 33: 'Josephine',
  35: 'Klamath', 37: 'Lake', 39: 'Lane', 41: 'Lincoln', 43: 'Linn', 45: 'Malheur', 47: 'Marion', 49: 'Morrow', 51: 'Multnomah',
  53: 'Polk', 55: 'Sherman', 57: 'Tillamook', 59: 'Umatilla', 61: 'Union', 63: 'Wallowa', 65: 'Wasco', 67: 'Washington',
  69: 'Wheeler', 71: 'Yamhill',
});
const OR_AREAS = Object.freeze([
  [51, 67, 5, 9, 71], [47, 53], [3, 43], [39], [29, 33], [17, 13, 31, 69], [11, 15, 19], [7, 57, 41],
  [27, 65, 55, 21], [59, 49, 61, 63], [45, 1, 23, 25], [35, 37],
]);
const orAreaOf = county => OR_AREAS.find(area => area.includes(Number(county))) || [Number(county)];

const soqlText = value => `'${String(value).replace(/'/g, "''")}'`;
const cityKey = city => String(city || '').replace(/\s+/g, ' ').trim().toUpperCase();

// ---------------------------------------------------------------------------
// Socrata access.

function createSocrataClient({ fetchImpl = global.fetch, now = () => Date.now() } = {}) {
  const meta = new Map();
  async function getJson(url) {
    let response;
    try {
      response = await fetchImpl(url, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    } catch (error) {
      throw codedError(/timeout|abort/i.test(error.name || '') ? 'state_data_timeout' : 'state_data_unreachable', error.message);
    }
    if (!response.ok) throw codedError('state_data_http', `state data returned ${response.status}`);
    try { return await response.json(); } catch (_) { throw codedError('state_data_invalid', 'state data returned invalid JSON'); }
  }
  return {
    async query(source, params) {
      const rows = await getJson(`${source.base}/resource/${source.id}.json?${new URLSearchParams(params)}`);
      if (!Array.isArray(rows)) throw codedError('state_data_invalid', 'state data returned no rows array');
      return rows;
    },
    /** The dataset's own "rows updated" date (YYYY-MM-DD, UTC). Cached for six hours. */
    async freshness(source) {
      const cached = meta.get(source.key);
      if (cached && now() - cached.at < META_CACHE_MS) return cached.value;
      const body = await getJson(`${source.base}/api/views/${source.id}.json`);
      const seconds = Number(body?.rowsUpdatedAt);
      if (!Number.isFinite(seconds) || seconds <= 0) throw codedError('state_data_invalid', 'state data has no update date');
      const value = new Date(seconds * 1000).toISOString().slice(0, 10);
      meta.set(source.key, { at: now(), value });
      return value;
    },
  };
}

// ---------------------------------------------------------------------------
// Selection (pure).

/**
 * Up to 15 rows: industrial classes first (largest first), then other
 * industrial-adjacent classes only to reach 10. One row per employer name.
 */
function selectRows(candidates, { max = MAX_ROWS, target = TARGET_ROWS } = {}) {
  const seen = new Set();
  const unique = [];
  for (const row of [...candidates].sort((a, b) => b.size - a.size || a.expires.localeCompare(b.expires) || a.employer.localeCompare(b.employer))) {
    const key = row.employer.toLowerCase().replace(/[^a-z0-9]/g, '');
    if (!key || seen.has(key)) continue;
    seen.add(key);
    unique.push(row);
  }
  const preferred = unique.filter(row => PREFERRED.has(row.industryKey));
  const others = unique.filter(row => !PREFERRED.has(row.industryKey));
  const picked = preferred.slice(0, max);
  if (picked.length < target) picked.push(...others.slice(0, target - picked.length));
  return picked;
}

function texasCandidate(row, window) {
  const name = String(row.insured_employer_name || '').trim();
  const premium = Number(row.state_standard_premium) || 0;
  const expires = String(row.policy_expiration_date || '').slice(0, 10);
  if (!name || !isBusinessName(name) || excludedName(name)) return null;
  if (String(row.insured_employer_state || '').toUpperCase() !== 'TX') return null;
  if (premium < TX_PREMIUM_MIN || premium > TX_PREMIUM_MAX) return null;
  if (!(expires >= window.from && expires <= window.to)) return null;
  const industryKey = classIndustry(row.governing_class_code);
  if (!industryKey) return null;
  const carrier = carrierName(row.coverage_provider_name);
  const code = String(row.governing_class_code || '').trim();
  return {
    employer: titleCase(untruncate(name, 34)), city: titleCase(row.insured_employer_city), industryKey,
    industry: industryKey === 'other' ? `Class ${code}` : `${INDUSTRY[industryKey]} (class ${code})`,
    expires, expiring: monthYear(expires), size: premium,
    why: `${premiumBand(premium)} premium${carrier ? `, insured with ${carrier}` : ''}`,
  };
}

const SMALL_WORDS = new Set(['and', 'or', 'of', 'the', 'for', 'in', 'on', 'to', 'except', 'other', 'all']);
/** "DRYWALL AND INSULATION CONTRACTORS" -> "Drywall and insulation contractors" (at most 60 characters, cut at a word). */
function naicsLabel(raw) {
  let text = String(raw || '').replace(/\s+/g, ' ').trim().toLowerCase();
  if (!text) return '';
  if (text.length > 60) text = text.slice(0, text.lastIndexOf(' ', 60)).replace(/[\s,(]+(?:and|or|of|the|for|in|except)?$/, '');
  return text.split(' ').map((word, index) => (index && SMALL_WORDS.has(word) ? word : index ? word : word.charAt(0).toUpperCase() + word.slice(1))).join(' ');
}

function oregonCandidate(row, window) {
  if (String(row.ppb_state || '').toUpperCase() !== 'OR') return null;
  if (String(row.ownership || '') !== '50' || ['1', '5'].includes(String(row.entity_code || ''))) return null;
  if (!OR_EMPLOYEE_BANDS.includes(String(row.employees_range || ''))) return null;
  const expires = String(row.liad_end_date || '').slice(0, 10);
  if (!(expires >= window.from && expires <= window.to)) return null;
  const names = [row.legal_business_name, row.dba_name].map(value => String(value || '').trim()).filter(Boolean);
  if (names.some(excludedName)) return null;
  const name = names.find(isBusinessName);
  if (!name) return null;
  const industryKey = naicsIndustry(row.naics);
  if (!industryKey) return null;
  const description = naicsLabel(row.naics_description);
  const insurer = carrierName(row.insurer_name);
  return {
    employer: titleCase(name), city: titleCase(row.ppb_city), industryKey,
    industry: description || INDUSTRY[industryKey],
    expires, expiring: monthYear(expires), size: OR_BAND_RANK[row.employees_range] || 0,
    why: `${bandLabel(row.employees_range)} staff${insurer ? `, insured with ${insurer}` : ''}`,
  };
}

// ---------------------------------------------------------------------------
// Renewal lists.

const TX_SELECT = ['insured_employer_name', 'insured_employer_city', 'insured_employer_state', 'insured_employer_zip',
  'policy_expiration_date', 'governing_class_code', 'state_standard_premium', 'coverage_provider_name'].join(',');
const OR_SELECT = ['legal_business_name', 'dba_name', 'ppb_city', 'ppb_state', 'county_code', 'naics', 'naics_description',
  'employees_range', 'liad_end_date', 'insurer_name', 'entity_code', 'ownership'].join(',');

function texasWhere(window, area) {
  return [`record_type='I'`, `peo_employee_leasing_policy='1'`, 'cancellation_effective_date IS NULL',
    `insured_employer_state='TX'`, `state_standard_premium >= ${TX_PREMIUM_MIN}`, `state_standard_premium <= ${TX_PREMIUM_MAX}`,
    `policy_expiration_date between '${window.from}T00:00:00' and '${window.to}T23:59:59'`, area].join(' AND ');
}

/** ZIP3 prefixes of the city's policies, then the metro they belong to. */
async function texasMetro(client, city) {
  const rows = await client.query(SOURCES.tx, { $select: 'insured_employer_zip', $limit: '400',
    $where: `record_type='I' AND insured_employer_state='TX' AND upper(insured_employer_city)=${soqlText(cityKey(city))}` });
  const counts = new Map();
  for (const row of rows) {
    const zip3 = String(row.insured_employer_zip || '').slice(0, 3);
    if (/^\d{3}$/.test(zip3)) counts.set(zip3, (counts.get(zip3) || 0) + 1);
  }
  const ranked = [...counts.entries()].sort((a, b) => b[1] - a[1]);
  if (!ranked.length) return null;
  const top = ranked[0][0];
  const metro = TX_METRO_ZIP3.find(([, zips]) => zips.includes(top));
  const zips = metro ? metro[1] : ranked.filter(([, n]) => n >= ranked[0][1] * 0.2).map(([zip]) => zip);
  return { name: metro ? metro[0] : null, zips };
}

async function oregonCounty(client, city) {
  const rows = await client.query(SOURCES.or, { $select: 'county_code,count(*)', $group: 'county_code',
    $where: `ppb_state='OR' AND upper(ppb_city)=${soqlText(cityKey(city))}` });
  const ranked = rows.map(row => [Number(row.county_code), Number(row.count || row.count_1 || 0)])
    .filter(([county]) => OR_COUNTIES[county]).sort((a, b) => b[1] - a[1]);
  return ranked.length ? ranked[0][0] : null;
}

/**
 * The renewal sample for one agency. Tier 1 is the agency's county (Oregon) or
 * city (Texas has no county field); with fewer than 8 employers the area widens
 * once to the metro. Fewer than 8 after that: { status: 'too_few' }. Never padded.
 */
async function buildRenewalSample({ hook, city, now = new Date(), client }) {
  const source = hook === 'renewal_list_tx' ? SOURCES.tx : hook === 'renewal_list_or' ? SOURCES.or : null;
  if (!source) throw codedError('unknown_hook', `no renewal data for ${hook}`);
  const window = renewalWindow(now);
  const freshness = await client.freshness(source);
  const label = String(city || '').replace(/\s+/g, ' ').trim();
  if (!label) return { status: 'too_few', reason: 'the lead has no city', source, freshness, window };
  const tiers = [];
  if (source === SOURCES.tx) {
    tiers.push({ scope: 'city', area: `${label}, TX`, where: `upper(insured_employer_city)=${soqlText(cityKey(label))}` });
    const metro = await texasMetro(client, label);
    if (metro) {
      tiers.push({ scope: 'metro', area: `${metro.name || label} area, TX`,
        where: `(${metro.zips.map(zip => `starts_with(insured_employer_zip,'${zip}')`).join(' OR ')})` });
    }
  } else {
    const county = await oregonCounty(client, label);
    if (!county) return { status: 'too_few', reason: `${label} is not in the Oregon data`, source, freshness, window };
    tiers.push({ scope: 'county', area: `${label} area, OR`, counties: [county] });
    const area = orAreaOf(county);
    if (area.length > 1) tiers.push({ scope: 'metro', area: `${label} area, OR`, counties: area });
  }
  let rows = [];
  let tier = tiers[0];
  for (const candidate of tiers.slice(0, 2)) {
    tier = candidate;
    const raw = source === SOURCES.tx
      ? await client.query(source, { $select: TX_SELECT, $where: texasWhere(window, candidate.where),
        $order: 'state_standard_premium DESC', $limit: '600' })
      : await client.query(source, { $select: OR_SELECT, $limit: '1500', $where: [
        `insurer_status='1'`, `ownership='50'`, `ppb_state='OR'`,
        `employees_range in(${OR_EMPLOYEE_BANDS.map(soqlText).join(',')})`,
        `liad_end_date between '${window.from}T00:00:00' and '${window.to}T23:59:59'`,
        `county_code in(${candidate.counties.map(county => soqlText(String(county))).join(',')})`].join(' AND ') });
    const build = source === SOURCES.tx ? texasCandidate : oregonCandidate;
    rows = selectRows(raw.map(row => build(row, window)).filter(Boolean));
    if (rows.length >= MIN_ROWS) break;
  }
  // The table says where each employer is; a list wholly inside the city says so.
  if (rows.length && rows.every(row => cityKey(row.city) === cityKey(label))) tier = { ...tier, area: `${label}, ${source.state}` };
  const base = { source, freshness, window, scope: tier.scope, area: tier.area, rows };
  if (rows.length < MIN_ROWS) {
    return { ...base, status: 'too_few', reason: `only ${rows.length} employer${rows.length === 1 ? '' : 's'} renewing in the ${tier.area} area` };
  }
  return { ...base, status: 'ready' };
}

// ---------------------------------------------------------------------------
// Hiring and growing (GetLeads).

const EXCLUDE_INDUSTRIES = Object.freeze(['Staffing and Recruiting', 'Human Resources Services', 'Insurance',
  'Insurance Agencies and Brokerages', 'Insurance Carriers', 'Insurance and Employee Benefit Funds', 'Government Administration',
  'Administration of Justice', 'Armed Forces', 'Law Enforcement', 'Legislative Offices', 'Public Policy Offices',
  'Military and International Affairs', 'Government Relations Services']);
const HIRING_CANDIDATES = 30;
const GROWTH_LIMIT = 15;            // at most 15 company rows (15 plan credits) per sample
const LIVE_TARGET = 24;             // live-checked employers sent to the company search, at most
const MAX_STAFF = 1000;
const POSTING_DAYS = 30;
const JOB_BOARD = /\b(?:jobs?|careers?|hiring|talent|search|indeed|ziprecruiter|monster|glassdoor)\b/i;

const pick = (row, pattern) => {
  const key = Object.keys(row || {}).find(name => pattern.test(name));
  return key ? row[key] : undefined;
};
const normDomain = value => String(value || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/\/.*$/, '');

function companyFacts(row) {
  const domain = normDomain(pick(row, /domain/i));
  const exact = Number(pick(row, /employee_count_exact|employee count exact|employee_profiles/i));
  const rangeText = String(pick(row, /employee_count_range|employee count range|company_size|size/i) || '');
  const rangeMax = (() => {
    const numbers = rangeText.replace(/,/g, '').match(/\d+/g);
    if (!numbers) return NaN;
    return /\+|or more/i.test(rangeText) ? Infinity : Number(numbers[numbers.length - 1]);
  })();
  const growthRaw = pick(row, /growth/i);
  const growth = growthRaw === null || growthRaw === undefined || growthRaw === '' ? NaN : Number(growthRaw);
  return {
    domain, name: String(pick(row, /^company_name$|^company name$|^name$/i) || '').trim(),
    staff: Number.isFinite(exact) && exact > 0 ? exact : rangeMax,
    growth, industry: String(pick(row, /industry/i) || '').trim(),
  };
}

const postingLink = post => {
  if (post.linkedin_job_url) return { url: post.linkedin_job_url, label: 'View on LinkedIn' };
  const entries = Object.entries(post.job_urls || {}).filter(([, url]) => /^https:\/\//.test(String(url || '')));
  if (!entries.length) return null;
  const [sourceName, url] = entries[0];
  const site = String(sourceName).replace(/[^a-z0-9 ]/gi, ' ').trim();
  return { url, label: `View on ${site ? site.charAt(0).toUpperCase() + site.slice(1) : 'job board'}` };
};

function cleanJobTitle(title) {
  let text = String(title || '').replace(/[‒–—―−]/g, '-').replace(/\s*[([].*?[)\]]/g, '');
  text = text.replace(/\s+-\s+.*$/, '').replace(/\s*[|,]\s*.*$/, '').replace(/\s+/g, ' ').trim();
  if (text && text === text.toUpperCase()) text = text.toLowerCase().replace(/\b[a-z]/g, c => c.toUpperCase());
  return text.slice(0, 40);
}

/** Live check of one employer: open postings it posted itself, in the state. */
function confirmPostings(postings, { domain, state, now }) {
  const cutoff = new Date(now).getTime() - POSTING_DAYS * DAY_MS;
  const live = (postings || []).filter(post => (post.is_open === 1 || post.is_open === true)
    && normDomain(post.company_domain) === domain
    && String(post.geo_admin_district || '').toUpperCase() === state
    && !STAFFING.test(String(post.company_name || ''))
    && (Date.parse(String(post.posted_at || '').slice(0, 10)) || 0) >= cutoff);
  if (!live.length) return null;
  live.sort((a, b) => String(b.posted_at || '').localeCompare(String(a.posted_at || '')));
  const cities = new Map();
  for (const post of live) {
    const city = String(post.geo_locality || '').trim();
    if (city) cities.set(city, (cities.get(city) || 0) + 1);
  }
  const withLink = live.find(postingLink);
  return {
    openRoles: live.length,
    exampleTitle: live.map(post => cleanJobTitle(post.title)).find(Boolean) || '',
    city: [...cities.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]?.[0] || '',
    link: withLink ? postingLink(withLink) : null,
  };
}

/**
 * Employers hiring now and growing, in the agency's city then (once) its state.
 * GetLeads jobs search (free jobs budget) finds them and each employer's own
 * postings are checked live (free). Only employers that pass go to the one paid
 * company search per area (headcount and 12-month growth), with a row limit of
 * the list's open slots: at most 15 plan credits per sample, every one a row.
 */
async function buildHiringSample({ city, state, now = new Date(), jobs, log = () => {} }) {
  const code = String(state || '').trim().toUpperCase();
  if (!STATE_NAMES[code]) return { status: 'too_few', reason: 'the lead has no US state' };
  const checkedOn = businessDate(now);
  const since = addDays(checkedOn, -POSTING_DAYS);
  const label = String(city || '').replace(/\s+/g, ' ').trim();
  const tiers = [];
  if (label) tiers.push({ scope: 'city', area: `${label}, ${code}`, filter: { city: label } });
  tiers.push({ scope: 'state', area: STATE_NAMES[code], filter: {} });
  const checked = new Set();
  const rows = new Map();
  let creditsUsed = 0;
  let tier = tiers[0];
  for (const candidate of tiers.slice(0, 2)) {
    tier = candidate;
    const grouped = await jobs.searchJobs({ ...candidate.filter, region: code, country: 'US', status: 'open', posted_since: since,
      job_functions: JOB_FUNCTIONS, group_by: 'company', limit: 100 });
    const companies = (grouped.data || [])
      .map(row => ({ name: String(row.company_name || '').trim(), domain: normDomain(row.company_domain),
        roles: Number(row.open_role_count ?? row.role_count) || 0 }))
      .filter(row => row.domain && row.name && !excludedName(row.name) && !JOB_BOARD.test(row.name) && !checked.has(row.domain))
      .sort((a, b) => b.roles - a.roles)
      .slice(0, HIRING_CANDIDATES);
    // 1. Live check (free): the employer's own open postings in the state, with a link.
    const live = new Map();
    for (const company of companies) {
      if (live.size >= LIVE_TARGET) break;
      checked.add(company.domain);
      let result;
      try {
        result = confirmPostings((await jobs.searchCompanyJobs(company.domain, { now, days: POSTING_DAYS })).data, { domain: company.domain, state: code, now });
      } catch (error) {
        log(`live check failed for ${company.domain}: ${error.code || error.message}`);
        throw error;
      }
      if (result && result.link) live.set(company.domain, { company, result });
    }
    // 2. Growth and size (paid), only for employers that passed, limited to the open slots.
    const slots = MAX_ROWS - rows.size;
    if (live.size && slots > 0) {
      const found = await jobs.searchCompanies({ domains: [...live.keys()], employee_profiles_on_linkedin_max: MAX_STAFF,
        employee_growth_rate_min: 0.1, exclude_industries: [...EXCLUDE_INDUSTRIES], limit: Math.min(GROWTH_LIMIT, slots, live.size),
        columns: ['company_name', 'company_domain', 'linkedin_employee_count_exact', 'linkedin_employee_growth_rate',
          'employee_count_range', 'company_industry'] });
      creditsUsed += (found.data || []).length;
      for (const raw of found.data || []) {
        const fact = companyFacts(raw);
        const hit = live.get(fact.domain);
        if (!hit || rows.has(fact.domain) || !(fact.staff <= MAX_STAFF) || !(fact.growth > 0) || EXCLUDE_INDUSTRIES.includes(fact.industry)) continue;
        const { company, result } = hit;
        rows.set(fact.domain, {
          employer: company.name, city: result.city, openRoles: result.openRoles, exampleTitle: result.exampleTitle,
          roles: `${result.openRoles} open${result.exampleTitle ? `, e.g. ${result.exampleTitle}` : ''}`,
          growth: `+${Math.round(fact.growth)}%`, growthValue: fact.growth, link: result.link, domain: fact.domain,
        });
      }
    }
    if (rows.size >= MIN_ROWS) break;
  }
  const list = [...rows.values()].sort((a, b) => b.openRoles - a.openRoles || b.growthValue - a.growthValue).slice(0, MAX_ROWS);
  const base = { scope: tier.scope, area: tier.area, rows: list, checkedOn, freshness: checkedOn, creditsUsed };
  if (list.length < MIN_ROWS) {
    return { ...base, status: 'too_few', reason: `only ${list.length} growing employer${list.length === 1 ? '' : 's'} with live postings found` };
  }
  return { ...base, status: 'ready' };
}

module.exports = {
  SOURCES, WINDOW_DAYS, MIN_ROWS, TARGET_ROWS, MAX_ROWS, TX_PREMIUM_MIN, TX_PREMIUM_MAX, EXCLUDE_INDUSTRIES, GROWTH_LIMIT,
  businessDate, addDays, renewalWindow, monthYear, longDate, titleCase, untruncate, carrierName, isBusinessName, excludedName,
  classIndustry, naicsIndustry, selectRows, texasCandidate, oregonCandidate, orAreaOf, OR_COUNTIES,
  createSocrataClient, buildRenewalSample, buildHiringSample, confirmPostings, companyFacts, cleanJobTitle, postingLink,
};
