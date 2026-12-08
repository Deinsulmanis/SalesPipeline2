'use strict';

/**
 * Security Firms Campaign: turn the approved list (a CSV with exactly the
 * profile's LIST_FIELDS columns, built from
 * runs-private/security-final-2026-12-05/approved-contacts.csv) into import
 * payloads for POST /api/security-firms/leads/import, and report what a local,
 * read-nothing evaluation would accept or refuse (batch rules only: the
 * production corpus and Suppression list are checked by the endpoint).
 *
 * Usage: node scripts/security-firms-payload.js <list.csv> <out_dir> <sourcing_run_id> [chunk_size]
 * Writes <out_dir>/payload_all.json (one body, for the dry run) and
 * <out_dir>/payload_<n>.json (chunks, for the real import). Lead data: keep
 * <out_dir> out of git. Prints counts only. Sends nothing, calls nothing.
 */

const fs = require('node:fs');
const path = require('node:path');
const { SF_IMPORT_SCHEMA, MAX_RECORDS, evaluateSecurityFirmsImport } = require('../integrations/security-firms-import');
const { LIST_FIELDS } = require('../integrations/security-firms-profile');
const { SECURITY_FIRMS } = require('../integrations/security-firms-campaign');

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
  if (!csvPath || !outDir || !sourcingRunId) throw new Error('usage: security-firms-payload.js <send_ready.csv> <out_dir> <sourcing_run_id> [chunk_size]');
  const chunkSize = Math.min(MAX_RECORDS, Number(chunkArg) || 400);
  const rows = parseCsv(fs.readFileSync(csvPath, 'utf8'));
  if (rows.length > MAX_RECORDS) throw new Error(`the list has ${rows.length} rows; one dry-run body holds at most ${MAX_RECORDS}`);
  const missing = LIST_FIELDS.filter(field => !(field in (rows[0] || {})));
  if (missing.length) throw new Error(`the list is missing column(s): ${missing.join(', ')}`);
  fs.mkdirSync(outDir, { recursive: true });
  const body = records => ({ schema: SF_IMPORT_SCHEMA, campaign_id: SECURITY_FIRMS.id, sourcing_run_id: sourcingRunId,
    records: records.map(r => ({ row: Object.fromEntries(LIST_FIELDS.map(field => [field, r[field] ?? ''])) })) });
  const all = body(rows);
  fs.writeFileSync(path.join(outDir, 'payload_all.json'), JSON.stringify(all));
  const files = [];
  for (let start = 0; start < rows.length; start += chunkSize) {
    const file = path.join(outDir, `payload_${files.length + 1}.json`);
    const chunk = body(rows.slice(start, start + chunkSize));
    fs.writeFileSync(file, JSON.stringify(chunk));
    files.push({ file: path.basename(file), records: chunk.records.length });
  }
  let n = 0;
  const local = evaluateSecurityFirmsImport(all, { leads: [], suppressedEmails: new Set() }, { newId: () => `local-${++n}` });
  const tally = keyOf => rows.reduce((acc, r) => { const key = keyOf(r) || '(blank)'; acc[key] = (acc[key] || 0) + 1; return acc; }, {});
  console.log(JSON.stringify({ rows: rows.length, files, localAccepted: local.accepted.length, localRefusalsByCode: local.refusalsByCode,
    bySignalPriority: tally(r => r.signal_priority), byEmailStatus: tally(r => r.email_status), byAdClass: tally(r => r.ad_class) }, null, 1));
}

main();
