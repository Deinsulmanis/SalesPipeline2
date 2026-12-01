#!/usr/bin/env node
'use strict';
// LinkedIn outreach through HeyReach (ScaleLab): the operator's script.
//
//   load <runs-private/.../linkedin_list.csv> [--default-arm side_by_side|re_engage] [--apply]
//       Queue the reviewed list in linkedin_outreach (status queued). Pushes nobody.
//       Without --apply it only shows what would be queued and what is skipped.
//
//   push [--apply --confirm <digest from the dry run>]
//       Today's push: the daily and weekly caps first, Arm A (side_by_side, an
//       email due within two business days) before Arm B (re_engage), highest
//       score first. Without --apply it is a dry run and pushes nobody.
//
//   sweep [--apply]
//       Email-side stops (take the lead out of its HeyReach campaign; if HeyReach
//       cannot, the owner is texted the lead's name to stop it by hand), requests
//       not accepted after 14 days, and the InMail recommendations.
//
//   summary [--out <file>]
//       The daily summary. Counts are printed; the InMail candidate list names
//       people, so it is written to a file (default: runs-private/) and not printed.
//
//   test-add <linkedin profile url> [--first-name X] [--last-name Y] [--company Z] [--note "text"] [--apply]
//   test-stop <linkedin profile url> [--apply]
//   test-events
//       Test mode: one named profile in the test campaign (HEYREACH_CAMPAIGN_ID_TEST),
//       to prove the add, the webhooks and the stop against the real HeyReach API.
//       Outside the caps and the lead tables. Without --apply nothing is sent.
//
// The list never leaves runs-private/ (git-ignored). This script holds no
// HeyReach key: it talks to this CRM's own dashboard API, which checks every
// lead against canonical state and talks to HeyReach with the key in Railway.
//
// Dashboard access: DASHBOARD_USER / DASHBOARD_PASSWORD from the environment or
// the checkout's .env (loaded in memory, never printed). In a cloud session the
// connection to the dashboard is already authenticated and they are not needed.

const fs = require('node:fs');
const path = require('node:path');
const { rowsFromCsv } = require('../integrations/linkedin-list');

const COMMANDS = ['load', 'push', 'sweep', 'summary', 'test-add', 'test-stop', 'test-events'];

function parseArgs(argv) {
  const args = { command: '', file: '', apply: false, confirm: '', defaultArm: '', baseUrl: '', out: '', firstName: '', lastName: '', company: '', note: '' };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => { i += 1; if (argv[i] === undefined) throw new Error(`${arg} needs a value`); return argv[i]; };
    if (arg === '--apply') args.apply = true;
    else if (arg === '--confirm') args.confirm = next();
    else if (arg === '--default-arm') args.defaultArm = next();
    else if (arg === '--base-url') args.baseUrl = next();
    else if (arg === '--out') args.out = next();
    else if (arg === '--first-name') args.firstName = next();
    else if (arg === '--last-name') args.lastName = next();
    else if (arg === '--company') args.company = next();
    else if (arg === '--note') args.note = next();
    else if (arg.startsWith('--')) throw new Error(`unknown option ${arg}`);
    else if (!args.command) args.command = arg;
    else if (!args.file) args.file = arg;
    else throw new Error(`unexpected argument ${arg}`);
  }
  if (!COMMANDS.includes(args.command)) throw new Error(`give a command: ${COMMANDS.join(', ')}`);
  if (args.command === 'load' && !args.file) throw new Error('load needs the path to linkedin_list.csv');
  if (['test-add', 'test-stop'].includes(args.command) && !args.file) throw new Error(`${args.command} needs one LinkedIn profile URL`);
  if (args.command === 'push' && args.apply && !/^[0-9a-f]{64}$/.test(args.confirm)) throw new Error('push --apply needs --confirm <digest> from the dry run');
  return args;
}

const lines = object => Object.entries(object || {}).sort((a, b) => b[1] - a[1]).map(([key, count]) => `  ${key}: ${count}`);

async function main() {
  const args = parseArgs(process.argv.slice(2));
  try { require('dotenv').config({ quiet: true }); } catch (_) { /* optional */ }
  const baseUrl = String(args.baseUrl || process.env.DASHBOARD_PUBLIC_URL || 'https://receptionist.scalelabai.ca').replace(/\/+$/, '');
  if (!/^https:\/\//i.test(baseUrl) && !/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i.test(baseUrl)) throw new Error('the dashboard URL must be https');
  const user = process.env.DASHBOARD_USER || '';
  const password = process.env.DASHBOARD_PASSWORD || '';
  const headers = { 'Content-Type': 'application/json', Accept: 'application/json',
    ...(user && password ? { Authorization: `Basic ${Buffer.from(`${user}:${password}`).toString('base64')}` } : {}) };
  const call = async (method, route, body) => {
    const response = await fetch(`${baseUrl}${route}`, { method, headers, signal: AbortSignal.timeout(280000), ...(body ? { body: JSON.stringify(body) } : {}) });
    const text = await response.text();
    let data;
    try { data = JSON.parse(text); } catch (_) { throw new Error(`the dashboard answered ${response.status} without JSON`); }
    if (!response.ok) { console.error(`Refused (${response.status}): ${data.error || 'request failed'}`); process.exitCode = 1; }
    return { ok: response.ok, data };
  };

  if (args.command === 'load') {
    const file = path.resolve(args.file);
    const rows = rowsFromCsv(fs.readFileSync(file, 'utf8'));
    if (!rows.length) throw new Error('the list has a header but no rows');
    console.log(`${args.apply ? 'LOAD' : 'DRY RUN'}: ${rows.length} row(s) from ${path.basename(file)}`);
    // Only what the queue needs leaves this machine: URL, email or lead id, arm, score, title.
    const { ok, data } = await call('POST', '/api/linkedin/outreach/load', { apply: args.apply, defaultArm: args.defaultArm,
      batch: path.basename(path.dirname(file)), rows: rows.map(row => ({ line: row.line, linkedinUrl: row.linkedinUrl, email: row.email,
        leadId: row.leadId, arm: row.arm, score: row.score, title: row.title })) });
    if (!ok) return;
    console.log(`To queue: ${data.summary.toQueue} (side_by_side ${data.summary.byArm.side_by_side}, re_engage ${data.summary.byArm.re_engage})   Skipped: ${data.summary.skipped}`);
    console.log(lines(data.summary.reasons).join('\n') || '  nothing skipped');
    const out = path.resolve(args.out || path.join(path.dirname(file), `linkedin_load_${args.apply ? 'result' : 'dry_run'}.json`));
    fs.writeFileSync(out, JSON.stringify({ at: new Date().toISOString(), ...data }, null, 2));
    console.log(`Skipped lines and reasons written to ${out}`);
    console.log(data.dryRun ? 'Nothing was queued. Add --apply to queue these leads (still pushes nobody).' : `Queued ${data.queued} lead(s). Nobody was pushed.`);
    return;
  }

  if (args.command === 'test-add' || args.command === 'test-stop') {
    const adding = args.command === 'test-add';
    const { ok, data } = await call('POST', `/api/linkedin/heyreach/test/${adding ? 'add' : 'stop'}`, { linkedinUrl: args.file, apply: args.apply,
      ...(adding ? { firstName: args.firstName, lastName: args.lastName, company: args.company, note: args.note } : {}) });
    if (!ok) return;
    console.log(`${data.dryRun ? 'DRY RUN' : 'TEST'}: ${adding ? 'add to' : 'stop in'} test campaign ${data.campaignId}: ${data.profileUrl}`);
    if (adding) console.log(`Fields sent with the lead: ${(data.fields || []).join(', ') || 'none'}${data.noteLength ? `; note of ${data.noteLength} characters` : ''}`);
    if (data.dryRun) { console.log('Nothing was sent to HeyReach. Add --apply to do it.'); return; }
    if (adding) console.log(`HeyReach campaign "${data.campaign.name}" (${data.campaign.status}): added ${data.added}, updated ${data.updated}, failed ${data.failed}. Now check test-events for the webhooks.`);
    else console.log(`HeyReach accepted the stop (lead member id ${data.memberId}).`);
    return;
  }

  if (args.command === 'test-events') {
    const { ok, data } = await call('GET', '/api/linkedin/heyreach/test/events');
    if (!ok) return;
    console.log(`Webhook events received from test campaign ${data.campaignId}: ${data.count}`);
    for (const event of data.events) console.log(`  ${event.occurredAt}  ${event.type}  ${event.profileUrl}  ${event.status}${event.touchedALead ? '  TOUCHED A LEAD (unexpected)' : ''}`);
    return;
  }

  if (args.command === 'push') {
    const { ok, data } = await call('POST', '/api/linkedin/outreach/push', { apply: args.apply, confirm: args.confirm });
    if (!ok) { if (data.digest) console.error(`Current digest: ${data.digest}`); return; }
    const quota = data.quota;
    console.log(`${data.dryRun ? 'DRY RUN' : 'PUSH'} for ${data.date}: daily ${quota.pushedToday}/${quota.dailyCap}${quota.week1 ? ' (week 1)' : ''}, last 7 days ${quota.pushedLast7}/${quota.weeklyCap}${quota.block ? `, no push today: ${quota.block}` : ''}`);
    for (const note of data.notes || []) console.log(`  note: ${note}`);
    console.log(`To push: ${data.summary.toPush} (side_by_side ${data.summary.byArm.side_by_side}, re_engage ${data.summary.byArm.re_engage}), notes ${data.summary.notes}`);
    if (data.summary.split) console.log(`Shares today: side_by_side ${data.summary.split.shares.side_by_side}, re_engage ${data.summary.split.shares.re_engage}; eligible: side_by_side ${data.summary.split.eligible.side_by_side}, re_engage ${data.summary.split.eligible.re_engage}`);
    if (data.summary.movedToReEngage) console.log(`Moved from side_by_side to the re_engage pool (email sequence finished without a push): ${data.summary.movedToReEngage}, of which pushed today ${data.summary.movedPushedToday}`);
    console.log(`Waiting: ${data.summary.waiting}`); console.log(lines(data.summary.waitingReasons).join('\n') || '  none');
    console.log(`Leaving the queue (never to be pushed): ${data.summary.toSuppress}`); console.log(lines(data.summary.suppressReasons).join('\n') || '  none');
    if (data.dryRun) console.log(data.summary.toPush ? `Nothing was pushed. To push exactly this plan: push --apply --confirm ${data.digest}` : 'Nothing to push.');
    else {
      const t = data.totals;
      console.log(`Pushed ${t.pushed} (HeyReach: added ${t.added}, updated ${t.updated}, failed ${t.failed}); returned to queue ${t.returnedToQueue}; uncertain ${t.uncertain}; left the queue ${t.suppressed}`);
      for (const error of data.errors || []) console.log(`  problem: ${error}`);
    }
    return;
  }

  if (args.command === 'sweep') {
    const { ok, data } = await call('POST', '/api/linkedin/outreach/sweep', { apply: args.apply });
    if (!ok) return;
    console.log(`${data.applied ? 'SWEEP' : 'DRY RUN'} for ${data.date}`);
    const reasons = {};
    for (const item of data.suppressed) reasons[item.reason] = (reasons[item.reason] || 0) + 1;
    console.log(`Email-side stops: ${data.suppressed.length}`); console.log(lines(reasons).join('\n') || '  none');
    console.log(`Stopped in HeyReach: ${data.stopped}; stops still owed: ${data.stopsOwed}; stop errors: ${data.stopErrors.length}`);
    if (data.manualStops && data.manualStops.owed) console.log(`To stop in HeyReach by hand (the API could not): ${data.manualStops.owed}; owner alerted now: ${data.manualStops.alerted}${data.manualStops.waiting ? `; alert waiting: ${data.manualStops.waiting}` : ''}. They are listed on the dashboard (LinkedIn).`);
    console.log(`Not accepted after 14 days: ${data.notAccepted.length}`);
    console.log(`InMail: ${data.inmail.recommended.length} newly recommended, ${data.inmail.alreadyRecommended} already recommended, ${data.inmail.creditsRemaining} credit(s) left, ${data.inmail.overCredits} more qualify but exceed the credits`);
    return;
  }

  const { ok, data } = await call('GET', '/api/linkedin/summary');
  if (!ok) return;
  const r = data.requests;
  console.log(`LinkedIn summary ${data.date}`);
  console.log(`Pushed today ${r.pushedToday}/${r.dailyCap}${r.week1 ? ' (week 1)' : ''}; last 7 days ${r.pushedLast7}/${r.weeklyCap}; requests sent today ${r.sentToday}, last 7 days ${r.sentLast7}${r.block ? `; no push today: ${r.block}` : ''}`);
  console.log(`Acceptance: ${data.acceptance.accepted}/${data.acceptance.sent}${data.acceptance.rate === null ? '' : ` (${data.acceptance.rate}%)`}; replies ${data.replies.total} (today ${data.replies.today}; message ${data.replies.message}, InMail ${data.replies.inmail})`);
  console.log(`InMail credits ${data.inmail.month}: ${data.inmail.remaining} left of ${data.inmail.monthly} (used ${data.inmail.used}, refunded ${data.inmail.refunded}); candidates today: ${data.inmail.candidates.length}`);
  const table = (title, groups) => { console.log(title); for (const g of groups) console.log(`  ${g.key}: pushed ${g.pushed}, sent ${g.sent}, accepted ${g.accepted}${g.acceptanceRate === null ? '' : ` (${g.acceptanceRate}%)`}, replied ${g.replied}${g.replyRate === null ? '' : ` (${g.replyRate}%)`}`); };
  table('By arm:', data.byArm);
  table('By note variant:', data.byNoteVariant);
  console.log(`Queue: ${data.queue.queued} queued, ${data.queue.suppressed} suppressed, ${data.queue.stopsOwed} HeyReach stop(s) owed`);
  if (data.inmail.candidates.length) {
    const out = path.resolve(args.out || path.join('runs-private', `linkedin_inmail_candidates_${data.date}.json`));
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, JSON.stringify(data.inmail.candidates, null, 2));
    console.log(`InMail candidates (name, company, title, LinkedIn URL, score, emails) written to ${out}`);
  }
}

main().catch(error => {
  console.error(`linkedin outreach: ${error.message}`);
  process.exitCode = 1;
});
