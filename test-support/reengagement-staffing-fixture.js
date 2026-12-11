'use strict';

// Invented Re-engagement Staffing Campaign leads for tests: a moved V1 row with
// a sealed profile, optionally approved and verified. No real prospect data.

const profileModule = require('../integrations/reengagement-staffing-profile');

const ARMED_ENV = Object.freeze({
  STAFFING_LAUNCH_ACTIVATED_AT: '2026-09-01T00:00:00.000Z',
  REENGAGEMENT_STAFFING_LIVE: 'true',
  REENGAGEMENT_STAFFING_INBOXES: 'scalelabaiteam',
  REENGAGEMENT_STAFFING_DAILY_SENDS: '10',
});

let seq = 0;
function profileJson(id, email, extra = {}) {
  return profileModule.serializeReengagementStaffingProfile({
    campaign_id: 'reengagement_staffing_campaign_1', reengagement: 'true', source_campaign: 'industrial_staffing_employer_acquisition_v1',
    original_lead_id: id, original_last_touch_date: '2026-10-14', original_campaign: 'Industrial Staffing Agency',
    original_template_id: 'industrial-staffing-agency', original_stage: 'Done', original_email_status: 'done', original_email_step: '3',
    original_last_emailed_at: '2026-10-14T15:02:00.000Z', original_sender_inbox_id: 'primary', original_campaign_notes: 'fixture',
    email, first_name: 'Dana', last_name: 'Smith', title: '', company: 'Fixture Staff', domain: email.split('@')[1],
    city: 'Columbus', state: 'OH', metro: 'columbus', verification_status: 'NOT_VERIFIED', pool_run_id: 'pool-fixture',
    moved_at: '2026-12-11T06:00:00.000Z', moved_by: 'owner',
    copy_status: 'ASSIGNED', copy_variant: 'sequence_1', copy_version: 'v1', copy_first_name: 'Dana', copy_metro: 'columbus',
    review_status: 'REVIEW_READY', assigned_at: '2026-12-11T06:00:00.000Z', assigned_by: 'owner', ...extra,
  });
}

/** A moved lead. `approved` makes it SEND_READY; `verified` ('YYYY-MM-DD result[ ...]') adds the GetLeads tag. */
function rsLead({ approved = false, verified = '2026-12-28 valid not catch-all', ...extra } = {}) {
  seq += 1;
  const id = `rsfx${seq}`;
  const email = `dana${seq}@fixturestaff${seq}.example`;
  const lead = {
    id, email, contactName: 'Dana Smith', company: `Fixture Staff ${seq}`, clientId: 'scalelab', leadNiche: 'industrial_staffing',
    tradeType: 'Industrial Staffing', campaign: 'Re-engagement Staffing Campaign', intendedCampaignVersion: 'reengagement_staffing_campaign_1',
    emailTemplateId: 'reengagement-staffing-campaign-1', stage: 'Done', emailStatus: 'done', emailStep: '3',
    lastEmailedAt: '2026-10-14T15:02:00.000Z', senderInboxId: 'primary',
    notes: verified ? `cohort=CORE_ICP [EMAIL VERIFY: getleads ${verified}]` : 'cohort=CORE_ICP',
    campaign_notes: profileJson(id, email),
  };
  if (approved) {
    lead.campaign_notes = profileModule.reengagementStaffingReviewedProfile(lead,
      { action: 'approve', approvedBy: 'owner', approvedAt: '2026-12-11T09:00:00.000Z' });
  }
  return { ...lead, ...extra };
}

/** A business-hours instant on a day key (17:00Z is morning on the US business clock, winter or summer). */
const at = dayKey => new Date(`${dayKey}T17:00:00.000Z`);

module.exports = { ARMED_ENV, rsLead, profileJson, at };
