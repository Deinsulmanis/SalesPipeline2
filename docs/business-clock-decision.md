# Which clock do the send windows follow?

**Decided 2026-12-01: B, pin to US Pacific. The owner-facing times stay on US Pacific too.** This commit carries the change; Railway's live commit says whether it is deployed.
Until it is live, do not change the Node version, the Railway builder or the base image of the production service.

## What was done after the decision

- **One definition.** `integrations/business-clock.js` holds `BUSINESS_TIMEZONE = 'America/Los_Angeles'`. Every hardcoded `America/Vancouver` in the server, the agent, the integration modules and the scripts now reads it, including the `timezone` of every scheduled job. No window, cap or cron expression changed.
- **Same behaviour in production, proven.** On timezone data from before the change, the production code and the pinned code give identical results for 21 clock functions over 24,950 instants (send windows, cadence days, day keys, the holiday calendar, quiet hours, offered meeting times, refill capacity, billing days) and identical fire times for all 15 scheduled jobs. On new data the pinned code gives those same results, where the production code would move on every one of them.
- **A test that fails if it moves.** `test/business-clock.test.js` states the winter schedule in UTC (windows 15:00 to 19:30, day rollover 08:00, alerts 14:00 to 05:00, offered times 18:00 and 21:00), fails on a stray zone name in code, and checks that every scheduled job names its clock.
- **Boot log.** The server prints one `[runtime]` line with the Node, ICU and tz versions and the offset of each clock.
- **Dashboard.** The business days the page computes in the browser use `America/Los_Angeles`. The time of day of a booked call (`callWhen`) is left on `America/Vancouver`, so it still shows on your own wall clock.
- **Database view.** `supabase/migrations/20261201000000_landing_funnel_daily_business_clock.sql` re-creates `landing_funnel_daily` with the US zone (owner approved 2026-12-01). On the database's current data it changes no row.
- **The owner clock: US Pacific (owner decision 2026-12-01).** Four times are about your day, not the prospect's: the alert quiet hours, the meeting times offered in reply drafts, the digest hour, and the call time quoted in the no-show text. They read `OWNER_TIMEZONE`, which is the business clock, so they behave as they did before. On a BC wall clock that is one hour later each winter: alerts 07:00 to 22:00, offered times 11:00 and 14:00, digest at 19:00. The no-show text now says "Pacific time". Moving them to a BC clock later is a one-line change.

## The problem

British Columbia stopped changing its clocks. Since 9 March 2026 it stays on UTC-7 all year. From the first Sunday of November to the second Sunday of March, Vancouver is now one hour ahead of US Pacific time (Los Angeles, Seattle). The rest of the year the two are the same.

The code names its clock `America/Vancouver` (82 places in 32 files) and the logs and docs call it "Pacific". Those used to be one clock. Now they are two, and which one the app follows depends only on how old the timezone data inside Node is.

| Runtime | Timezone data | Vancouver on 30 Nov 2026 |
|---|---|---|
| Production (Railway) | Node 20.18.1 with ICU 74.2, tz 2023c | UTC-8, the same as US Pacific |
| Any current Node (22.23.5 checked) | tz 2026e | UTC-7 |

Production follows US Pacific today only because its data is older than the change (tz release 2026b, 22 April 2026). The first build that brings newer data moves every Vancouver-based time in the app **one hour earlier** in winter, with no code change. Nothing unsafe happens: suppression, the final send gate and reservations do not read this clock, and the caps count the same sends either way. But every email would reach prospects an hour earlier for about four and a half months a year, unannounced.

## The decision

- **A. Follow Vancouver.** The app runs on your wall clock. This takes effect when production gets newer timezone data.
- **B. Pin to US Pacific** (`America/Los_Angeles`). The app keeps doing what production does today, whatever data the runtime has.

The two differ only in winter (this season: 1 Nov 2026 to 14 Mar 2027). "Your clock" below is a wall clock in BC, which is what `integrations/meeting-times.js` takes as the owner's local time.

| In winter | A. Follow Vancouver | B. Pin to US Pacific |
|---|---|---|
| **Send windows** (weekdays, :00 and :30, 07:00 to 11:30) | 14:00 to 18:30 UTC. Prospects get mail one hour earlier than today: 06:00 to 10:30 Pacific, 08:00 to 12:30 Central, 09:00 to 13:30 Eastern. On your clock: 07:00 to 11:30. | 15:00 to 19:30 UTC, as today. Prospects: 07:00 to 11:30 Pacific, 09:00 to 13:30 Central, 10:00 to 14:30 Eastern, the same all year. On your clock: 08:00 to 12:30. |
| **Quiet hours** for your reply alerts (alerts allowed 06:00 to 21:00) | 06:00 to 21:00 on your clock. | 07:00 to 22:00 on your clock, as today. |
| **Daily cap day** (resets at midnight) | Resets at midnight on your clock (07:00 UTC). | Resets at 01:00 on your clock (08:00 UTC), as today. |

The cap row makes no practical difference: no send goes out between 07:00 and 08:00 UTC, so both options count the same sends on the same days. Only late-evening events, such as a reply at 23:30, land on a different report day.

Everything else on this clock moves with the choice: follow-up due times, the holiday calendar, the 06:40 refill, the 18:00 digest and the times offered in reply drafts.

## Recommendation: B

1. The windows exist for prospects, and US prospects still change their clocks. B keeps mail arriving at the same local time for them all year. A keeps it fixed on your clock and moves it for them.
2. B changes nothing today. On data from before the change the two zones are identical at every hour (checked hourly for 2020 to 2030 on Node 20.18.1, tz 2024b), so the pin is the same schedule, and a later Node upgrade stops being a risk.
3. Jole's schedule assumes Pacific is two hours behind Chicago: the shared 07:00 to 09:30 Pacific runs are Jole's 09:00 to 11:30 Chicago windows (`server.js`). That holds under B. Under A the gap is one hour in winter, and the Jole refill and hand-off times need rework before Jole sends again.
4. The holiday calendar is US holidays.

One point for you to weigh: four things are about your day, not the prospect's. They are the alert quiet hours, the two meeting times offered in reply drafts (10:00 and 13:00 "owner time"), the 18:00 digest and the call time quoted in the no-show text. In production today they already run an hour late on your real clock: alerts 07:00 to 22:00, offered times 11:00 and 14:00, digest at 19:00. Under B they stay that way each winter unless they are set to follow your own clock.

## What each choice needs

**B:** one reviewed change: a single shared constant in place of the 82 literals (including the cron `timezone` options, the dashboard page and one database view), the tests that pin the zone name moved on purpose, and a boot log line with the Node, ICU and tz versions. Deployed outside a send window. No window, cap or cron expression changes.

**A:** no change to the send code, but choose the date: upgrade the runtime on purpose instead of waiting for it. Winter sends move an hour earlier from that deploy, and follow-ups whose previous email went out after 18:30 UTC (the last hour of today's windows) slip one business day, once. Rework the Jole times and rename "Pacific" in logs and docs.

## What was checked

- **tz database:** release 2026b (2026-04-22) records "British Columbia moved to permanent -07 on 2026-03-09". The current release is 2026f (2026-10-27).
- **Production runtime:** Railway deployments `f20568e3` (2026-12-01 02:54 UTC) and `485833bb` (04:48 UTC, live), both commit `90fb34c` on `fix/send-throughput-20261020`. Each build log shows Nixpacks 1.41.0 installing `nodejs_20` from nixpkgs snapshot `ffeebf0`, and npm reports Node v20.18.1. That snapshot builds Node against its own ICU 74.2, which carries tz 2023c. The ICU version is read from the snapshot, not from the running process: no boot log line or endpoint prints it.
- **Production behaviour:** on Mon 2026-11-30 the send job fired at 15:00, 15:30 … 19:30 UTC (ten runs, none at 14:00 or 14:30) and the 18:00 digest at 02:00 UTC. All 942 ScaleLab Campaign 3 sends from 20 to 30 Nov are between 15:01 and 19:37 UTC.
- **Two more copies of the data:** Supabase Postgres 17.6 also has Vancouver at UTC-8 today, and one view (`landing_funnel_daily`) groups by Vancouver day; it will move when Supabase updates, independently of Node. Current Chrome already has Vancouver at UTC-7, so the times the dashboard formats in the browser can show one hour later than the server's "Pacific".
- **What would bring newer data:** the Node binary comes from the builder's fixed snapshot, so anything that replaces it (another builder, a Dockerfile, a newer Nixpacks). Every build already warns that `puppeteer@25` wants Node 22.12 or newer.

## Tests

Full suite on both old data (Node 20.18.1, tz 2024b) and new data (Node 22.23.5, tz 2026e): 3,825 tests, 3,818 pass, 0 fail, 7 skipped on each.

Before the decision, four tests failed in cloud sessions. They were made independent of the timezone data version (`test-support/zone-clock.js`). One of the four was not a timezone failure: `a contacted lead keeps its thread even if its id is on the list` rendered on today's date against a 45-day evidence rule and had failed on every runtime since 2026-11-21.

With the pin, the tests that pinned the zone name were moved to `America/Los_Angeles` on purpose, and the tests that model the business or owner clock now read that clock. The zone labels they print ("PDT", "PST") are the US ones, which do not depend on the data version.
