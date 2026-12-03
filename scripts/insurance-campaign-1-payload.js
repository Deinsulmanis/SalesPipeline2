'use strict';

/**
 * Insurance Campaign 1: turn the approved list (a CSV with the columns of
 * approved_contacts_AB.csv) into import payloads for
 * POST /api/insurance/campaign-1/leads/import, and report what a local,
 * read-nothing evaluation would accept or refuse (batch rules only: the
 * production corpus and Suppression list are checked by the endpoint).
 *
 * Usage: node scripts/insurance-campaign-1-payload.js <approved.csv> <out_dir> <sourcing_run_id> [chunk_size]
 * Writes <out_dir>/payload_<n>.json (lead data: keep <out_dir> out of git) and
 * prints counts only. Sends nothing, calls nothing.
 */

const fs = require('node:fs');
const path = require('node:path');
const { INS_IMPORT_SCHEMA, MAX_RECORDS, evaluateInsuranceImport } = require('../integrations/insurance-campaign-1-import');
const { LIST_FIELDS } = require('../integrations/insurance-campaign-1-profile');

function parseCsv(text) {
  const rows = [];
  let row = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') { cell += '"'; i += 1; } else if (ch === '"') quoted = false; else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') { row.push(cell); cell = ''; } else if (ch === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; } else if (ch !== '\r') cell += ch;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  const [header, ...body] = rows.filter(r => r.some(value => value !== ''));
  return body.map(values => Object.fromEntries(header.map((name, i) => [name.replace(/^﻿/, '').trim(), values[i] ?? ''])));
}

function main() {
  const [csvPath, outDir, sourcingRunId, chunkArg] = process.argv.slice(2);
  if (!csvPath || !outDir || !sourcingRunId) throw new Error('usage: insurance-campaign-1-payload.js <approved.csv> <out_dir> <sourcing_run_id> [chunk_size]');
  const chunkSize = Math.min(MAX_RECORDS, Number(chunkArg) || 350);
  const rows = parseCsv(fs.readFileSync(csvPath, 'utf8'));
  const missing = [...LIST_FIELDS, 'final_hook'].filter(field => !(field in (rows[0] || {})));
  if (missing.length) throw new Error(`the list is missing column(s): ${missing.join(', ')}`);
  fs.mkdirSync(outDir, { recursive: true });
  const tally = keyOf => rows.reduce((acc, r) => { const key = keyOf(r) || '(blank)'; acc[key] = (acc[key] || 0) + 1; return acc; }, {});
  // Local evaluation, chunk by chunk, each chunk seeing the leads the earlier ones accepted.
  const accepted = [];
  const refusalsByCode = {};
  let n = 0;
  const files = [];
  for (let start = 0; start < rows.length; start += chunkSize) {
    const payload = { schema: INS_IMPORT_SCHEMA, sourcing_run_id: sourcingRunId,
      records: rows.slice(start, start + chunkSize).map(r => ({ row: Object.fromEntries([...LIST_FIELDS, 'final_hook'].map(field => [field, r[field] ?? ''])) })) };
    const file = path.join(outDir, `payload_${files.length + 1}.json`);
    fs.writeFileSync(file, JSON.stringify(payload));
    files.push({ file: path.basename(file), records: payload.records.length });
    const result = evaluateInsuranceImport(payload, { leads: accepted, suppressedEmails: new Set() }, { newId: () => `local-${++n}` });
    accepted.push(...result.accepted.map(item => item.lead));
    for (const [code, count] of Object.entries(result.refusalsByCode)) refusalsByCode[code] = (refusalsByCode[code] || 0) + count;
  }
  console.log(JSON.stringify({ rows: rows.length, files, localAccepted: accepted.length, localRefusalsByCode: refusalsByCode,
    byCohort: tally(r => r.cohort), byFinalHook: tally(r => r.final_hook), byHookSegment: tally(r => r.hook_segment) }, null, 1));
}

main();
