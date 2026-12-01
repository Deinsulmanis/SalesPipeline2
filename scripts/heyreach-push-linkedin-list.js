#!/usr/bin/env node
'use strict';
// Push a reviewed LinkedIn list into one named HeyReach campaign (ScaleLab).
//
//   node scripts/heyreach-push-linkedin-list.js runs-private/linkedin-reengage-<date>/linkedin_list.csv --campaign "<HeyReach campaign name>"
//       Dry run (the default). Pushes nothing. Prints who would be pushed and
//       who is skipped and why, and writes the full plan next to the list.
//
//   ... --apply --confirm <digest printed by the dry run> [--account-id <HeyReach LinkedIn account id>]
//       The real run, on the owner's go-ahead only. Refused unless the plan is
//       still exactly the one the dry run showed.
//
// The list needs a LinkedIn URL column and an email (or lead_id) column; name
// and company columns are optional. The list never leaves runs-private/ (git-ignored).
//
// This script holds no HeyReach key. It sends the list to this CRM's own
// dashboard API, which checks every row against canonical lead state and talks
// to HeyReach with the key stored in Railway. Suppressed leads and leads in an
// active sequence are skipped there, at the moment of the run.
//
// Dashboard access: DASHBOARD_USER / DASHBOARD_PASSWORD from the environment or
// the checkout's .env (loaded in memory, never printed). In a cloud session the
// connection to the dashboard is already authenticated and they are not needed.

const fs = require('node:fs');
const path = require('node:path');
const { rowsFromCsv } = require('../integrations/heyreach-push');

function parseArgs(argv) {
  const args = { file: '', campaign: '', apply: false, confirm: '', accountId: '', baseUrl: '', out: '' };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => { i += 1; if (argv[i] === undefined) throw new Error(`${arg} needs a value`); return argv[i]; };
    if (arg === '--campaign') args.campaign = next();
    else if (arg === '--apply') args.apply = true;
    else if (arg === '--confirm') args.confirm = next();
    else if (arg === '--account-id') args.accountId = next();
    else if (arg === '--base-url') args.baseUrl = next();
    else if (arg === '--out') args.out = next();
    else if (arg.startsWith('--')) throw new Error(`unknown option ${arg}`);
    else if (!args.file) args.file = arg;
    else throw new Error(`unexpected argument ${arg}`);
  }
  if (!args.file) throw new Error('give the path to linkedin_list.csv');
  if (!args.campaign) throw new Error('give the HeyReach campaign name with --campaign "<name>"');
  if (args.apply && !/^[0-9a-f]{64}$/.test(args.confirm)) throw new Error('--apply needs --confirm <digest> from the dry run');
  if (args.accountId && !/^\d+$/.test(args.accountId)) throw new Error('--account-id must be a number');
  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  try { require('dotenv').config({ quiet: true }); } catch (_) { /* optional */ }
  const file = path.resolve(args.file);
  const rows = rowsFromCsv(fs.readFileSync(file, 'utf8'));
  if (!rows.length) throw new Error('the list has a header but no rows');
  const baseUrl = String(args.baseUrl || process.env.DASHBOARD_PUBLIC_URL || 'https://receptionist.scalelabai.ca').replace(/\/+$/, '');
  if (!/^https:\/\//i.test(baseUrl) && !/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i.test(baseUrl)) throw new Error('the dashboard URL must be https');
  const user = process.env.DASHBOARD_USER || '';
  const password = process.env.DASHBOARD_PASSWORD || '';
  const headers = { 'Content-Type': 'application/json', Accept: 'application/json',
    ...(user && password ? { Authorization: `Basic ${Buffer.from(`${user}:${password}`).toString('base64')}` } : {}) };

  console.log(`${args.apply ? 'REAL RUN' : 'DRY RUN'}: ${rows.length} row(s) from ${path.basename(file)} -> HeyReach campaign "${args.campaign}"`);
  const response = await fetch(`${baseUrl}/api/linkedin/heyreach/push`, {
    method: 'POST', headers, signal: AbortSignal.timeout(280000),
    body: JSON.stringify({ campaignName: args.campaign, rows, apply: args.apply, confirm: args.confirm,
      ...(args.accountId ? { accountId: Number(args.accountId) } : {}), sourceFile: path.basename(file) }),
  });
  const text = await response.text();
  let data;
  try { data = JSON.parse(text); } catch (_) { throw new Error(`the dashboard answered ${response.status} without JSON`); }

  // The full plan names people: it is written beside the list, never printed.
  const out = path.resolve(args.out || path.join(path.dirname(file), `heyreach_push_${args.apply ? 'result' : 'dry_run'}.json`));
  fs.writeFileSync(out, JSON.stringify({ at: new Date().toISOString(), campaignName: args.campaign, ...data }, null, 2));

  if (data.campaign) console.log(`Campaign: ${data.campaign.name} (id ${data.campaign.id}, status ${data.campaign.status || 'unknown'})`);
  else if (data.campaignNote) console.log(`Campaign not resolved: ${data.campaignNote}`);
  if (data.summary) {
    console.log(`Eligible: ${data.summary.eligible}   Skipped: ${data.summary.skipped}   Rows: ${data.summary.rows}`);
    for (const [reason, count] of Object.entries(data.summary.reasons || {}).sort((a, b) => b[1] - a[1])) console.log(`  skipped ${reason}: ${count}`);
    if (data.summary.eligibleRepliedByEmail) console.log(`  note: ${data.summary.eligibleRepliedByEmail} eligible lead(s) replied by email before (see the plan file)`);
  }
  console.log(`Plan written to ${out}`);
  if (!response.ok) {
    console.error(`Refused (${response.status}): ${data.error || 'request failed'}`);
    if (data.result) console.error(`  attempted ${data.result.totals.attempted}, added ${data.result.totals.added}, updated ${data.result.totals.updated}, failed ${data.result.totals.failed}`);
    process.exitCode = 1;
    return;
  }
  if (data.dryRun) {
    console.log('Nothing was pushed.');
    if (data.campaign) console.log(`To push exactly this plan: add  --apply --confirm ${data.digest}`);
    else console.log('The real run needs HEYREACH_ENABLED=true and a campaign that resolves; run the dry run again then.');
    return;
  }
  const totals = data.result.totals;
  console.log(`Pushed. attempted ${totals.attempted}, added ${totals.added}, updated ${totals.updated}, failed ${totals.failed}, requests ${totals.requests} (batch ${data.batchId})`);
}

main().catch(error => {
  console.error(`heyreach-push-linkedin-list: ${error.message}`);
  process.exitCode = 1;
});
