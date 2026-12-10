'use strict';

/**
 * One Commercial Roofing email from the lead's sealed profile: the assigned
 * variant, the pinned copy version and the per-lead copy values, with the same
 * ScaleLab compliance footer as Campaign 3, Campaign 4 and Insurance Campaign 1
 * (no website line; "Ref: SA-48271" last, so Gmail filtering and reply routing
 * hold). Throws for a lead whose profile is unreadable or awaiting copy.
 *
 * Rendering is not sending: commercialRoofingSendBlock still refuses every
 * Commercial Roofing lead, and the agent has no Commercial Roofing branch.
 * Used for review and for checking stored assignments against the dry run.
 */

const { COMMERCIAL_ROOFING, isCommercialRoofingMarked, commercialRoofingRenderProblem } = require('./commercial-roofing-campaign');
const { readCommercialRoofingProfile } = require('./commercial-roofing-profile');
const { renderCommercialRoofingCopy, crCopyProblem } = require('./commercial-roofing-copy');
const { appendStaffingComplianceFooter, staffingSenderIdentity, staffingComplianceError } = require('./staffing-compliance');

function renderCommercialRoofingEmail(lead = {}, step = 1, options = {}) {
  if (!isCommercialRoofingMarked(lead)) throw new Error('Commercial Roofing lead required');
  const read = readCommercialRoofingProfile(lead, { campaignId: COMMERCIAL_ROOFING.id });
  if (!read.ok) throw new Error(`Commercial Roofing Email ${step} refused: ${read.reason}${read.detail ? ` (${read.detail})` : ''}`);
  if (read.awaitingCopy) throw new Error(`Commercial Roofing Email ${step} refused: the lead is awaiting copy`);
  const problem = commercialRoofingRenderProblem(read);
  if (problem) throw new Error(`Commercial Roofing Email ${step} refused: ${problem}`);
  const identity = staffingSenderIdentity(options.env || process.env, options);
  const rendered = renderCommercialRoofingCopy({
    copyVersion: read.copyVersion, step, vars: read.vars,
    appendFooter: body => appendStaffingComplianceFooter(body, identity, { includeWebsite: false }),
  });
  return { subject: step === 1 ? rendered.subject : null, approvedSubject: rendered.subject, body: rendered.body, core: rendered.core,
    step, campaignId: COMMERCIAL_ROOFING.id, copyVariant: read.variant, copyVersion: read.copyVersion,
    openerRule: read.vars.opener_rule, copyVersionReason: 'pinned_on_profile' };
}

/** Why an assembled Commercial Roofing email may not be sent, or null. */
function validateCommercialRoofingEmail({ subject, body, core, leadId, step = 1 } = {}) {
  return crCopyProblem({ subject: subject || '', body: core || '', step }) || staffingComplianceError(body, { leadId });
}

module.exports = { renderCommercialRoofingEmail, validateCommercialRoofingEmail };
