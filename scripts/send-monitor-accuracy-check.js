#!/usr/bin/env node
'use strict';

/**
 * Send Monitor accuracy check (READ-ONLY).
 *
 *   node scripts/send-monitor-accuracy-check.js 2026-12-08
 *   node scripts/send-monitor-accuracy-check.js 2026-12-08 --json
 *
 * Builds the Send Monitor's numbers for one past business-clock day exactly as
 * GET /api/send-monitor does (same Supabase GET reader, same counting module),
 * and prints the SQL that counts the same things straight from crm_events.
 * Run the SQL in the Supabase SQL editor (or any read-only client) and compare:
 * every line must match.
 *
 * It prints counts only: no lead, email or company. It only issues HTTP GET
 * requests and writes nothing anywhere.
 */

require('dotenv').config({ quiet: true });

const { BUSINESS_TIMEZONE } = require('../integrations/business-clock');
const { vancouverDayStart } = require('../integrations/sequence-timing');
const { addDays, buildSendMonitorModel, sendMonitorView, COLD_SEND_TYPES, BOUNCE_TYPES, HUMAN_REPLY_TYPES, POSITIVE_REPLY_TYPES } = require('../integrations/send-monitor');
const { readMonitorEvents } = require('../integrations/send-monitor-route');

const list = values => values.map(value => `'${value}'`).join(', ');
const NOT_JOLE = `coalesce(campaign_version,'') not ilike 'jole%' and coalesce(sender_inbox_id,'') not ilike 'jole%' and coalesce(metadata->>'clientId','') <> 'jole'`;

function sqlFor(day) {
  const onDay = `(occurred_at at time zone '${BUSINESS_TIMEZONE}')::date = date '${day}'`;
  const sends = `select distinct on (coalesce(provider_message_id, metadata->>'gmailMessageId', 'event:' || event_id))
      coalesce(nullif(campaign_version,''), 'unattributed') as campaign,
      coalesce(sequence_step, case when event_type = 'initial_email_sent' then 1 else 0 end) as step,
      coalesce(nullif(sender_inbox_id,''), 'primary') as inbox
    from crm_events
    where event_type in (${list(COLD_SEND_TYPES)}) and ${onDay} and ${NOT_JOLE}
    order by coalesce(provider_message_id, metadata->>'gmailMessageId', 'event:' || event_id), occurred_at`;
  return {
    sendsTotal: `with s as (${sends}) select count(*) from s;`,
    sendsByCampaign: `with s as (${sends}) select campaign, count(*) from s group by 1 order by 1;`,
    sendsByStep: `with s as (${sends}) select step, count(*) from s group by 1 order by 1;`,
    sendsByInbox: `with s as (${sends}) select inbox, count(*) from s group by 1 order by 1;`,
    bouncesTotal: `select count(distinct coalesce(metadata->>'originalGmailMessageId', provider_message_id, metadata->>'gmailMessageId', 'event:' || event_id))
    from crm_events b
    where event_type in (${list(BOUNCE_TYPES)}) and ${onDay} and ${NOT_JOLE}
      and not exists (select 1 from crm_events r where r.event_type = 'email_bounce_retracted'
        and r.event_id = 'bounce-retraction:' || b.event_id and r.metadata->>'decision' is not null);`,
    humanReplies: `with m as (
      select coalesce(metadata->>'gmailMessageId', metadata->>'providerMessageId', provider_message_id, 'event:' || event_id) as msg,
        bool_or(event_type in (${list(HUMAN_REPLY_TYPES)})) as human,
        bool_or(event_type in (${list(POSITIVE_REPLY_TYPES)})) as positive
      from crm_events
      where event_type in (${list([...HUMAN_REPLY_TYPES, 'out_of_office_reply'])}) and ${onDay} and ${NOT_JOLE}
      group by 1),
    o as (select distinct on (metadata->>'providerMessageId') metadata->>'providerMessageId' as msg, metadata->'next'->>'state' as state
      from crm_events where event_type = 'reply_classification_override' and metadata->>'status' = 'active'
      order by metadata->>'providerMessageId', occurred_at desc)
    select count(*) filter (where m.human and coalesce(o.state,'') <> 'automated_reply') as human_replies,
      count(*) filter (where m.human and (o.state = 'positive' or (o.state is null and m.positive))) as positive_replies
    from m left join o on o.msg = m.msg;`,
  };
}

async function main() {
  const day = process.argv[2];
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day || '')) {
    console.error('usage: node scripts/send-monitor-accuracy-check.js YYYY-MM-DD [--json]');
    process.exit(2);
  }
  const since = addDays(day, -14);
  const events = await readMonitorEvents({ sinceIso: new Date(vancouverDayStart(since)).toISOString() });
  if (!events.ok) {
    console.error(`could not read events: ${events.error}`);
    process.exit(1);
  }
  // "Now" is the last minute of that day, so its numbers are the day's "today".
  const nowMs = vancouverDayStart(addDays(day, 1)) - 60 * 1000;
  const model = buildSendMonitorModel({ events: events.rows, nowMs, senders: [] });
  const view = sendMonitorView(model, { from: day, to: day });
  const today = view.todaySection;
  const history = view.history.days.find(entry => entry.day === day) || { totals: {} };
  const api = {
    day,
    sendsTotal: today.sends.total,
    sendsByCampaign: Object.fromEntries(today.sends.byCampaign.map(row => [row.id, row.count])),
    sendsByStep: Object.fromEntries(today.sends.byStep.map(row => [row.step, row.count])),
    sendsByInbox: Object.fromEntries(today.sends.byInbox.map(row => [row.id, row.count])),
    bouncesTotal: today.bounces.total.bounces,
    humanReplies: today.replies.total.human,
    positiveReplies: today.replies.total.positive,
    historyRow: history.totals,
    eventRowsRead: events.rows.length,
    truncated: Boolean(events.truncated),
  };
  if (process.argv.includes('--json')) {
    console.log(JSON.stringify({ api, sql: sqlFor(day) }, null, 2));
    return;
  }
  console.log(`Send Monitor numbers for ${day} (${BUSINESS_TIMEZONE} day), as the API computes them:`);
  console.log(JSON.stringify(api, null, 2));
  console.log('\nSQL that must give the same numbers:');
  for (const [name, sql] of Object.entries(sqlFor(day))) console.log(`\n-- ${name}\n${sql}`);
}

if (require.main === module) {
  main().catch(error => { console.error(error?.message || error); process.exit(1); });
}

module.exports = { sqlFor };
