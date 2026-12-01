-- The daily landing funnel groups by the business-clock day (US Pacific).
--
-- Owner decision 2026-12-01 (docs/business-clock-decision.md): the business
-- clock is America/Los_Angeles, not America/Vancouver. British Columbia has
-- been on UTC-7 all year since 2026-03-09, so on timezone data from tz release
-- 2026b onward Vancouver is an hour ahead of US Pacific from early November to
-- mid March. This view named Vancouver; it would have moved every winter
-- sent_date boundary by an hour the day the database's timezone data was
-- updated, and stopped agreeing with the application's day keys
-- (integrations/business-clock.js).
--
-- Same columns, same grouping, same options and grants as
-- 20260925000000_landing_link_attribution.sql: only the zone name changes. On
-- timezone data older than 2026b the two zones are identical, so applying this
-- changes no row of the view. Safe to run more than once.

create or replace view public.landing_funnel_daily with (security_invoker = true) as
select (f.sent_at at time zone 'America/Los_Angeles')::date as sent_date,
       f.source, f.campaign_id, f.campaign_version, f.sender_inbox_id, f.template_version,
       count(*)                                           as links_sent,
       count(distinct f.lead_id)                          as leads_sent,
       count(*) filter (where f.raw_sessions > 0)         as links_with_raw_visit,
       count(*) filter (where f.visible_sessions > 0)     as links_visible,
       count(*) filter (where f.engaged_sessions > 0)     as links_engaged,
       count(*) filter (where f.interacted_sessions > 0)  as links_interacted,
       count(*) filter (where f.intent_sessions > 0)      as links_with_intent,
       count(*) filter (where f.video_played)             as links_video_played,
       count(*) filter (where f.video_completed)          as links_video_completed,
       count(*) filter (where f.meeting_section_viewed)   as links_meeting_section_viewed,
       count(*) filter (where f.booking_cta_clicked)      as links_booking_cta_clicked,
       count(*) filter (where f.repeat_visit)             as links_repeat_visit,
       count(distinct f.lead_id) filter (where exists (
         select 1 from public.landing_booking_attribution b
          where b.lead_id = f.lead_id and b.booked_at >= f.sent_at)) as leads_booked_after_send
  from public.landing_link_funnel f
 where f.sent_at is not null
 group by 1, 2, 3, 4, 5, 6;

revoke all on public.landing_funnel_daily from public, anon, authenticated;
grant select on public.landing_funnel_daily to service_role;
