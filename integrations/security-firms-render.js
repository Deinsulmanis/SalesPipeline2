'use strict';

/**
 * One Security Firms Campaign email from the lead's sealed profile: the assigned
 * variant, the pinned copy version and the per-lead copy values, with the same
 * ScaleLab compliance footer as Campaign 3, Campaign 4 and Insurance Campaign 1
 * (no website line; "Ref: SA-48271" last, so Gmail filtering and reply routing
 * hold). Throws for a lead whose profile is unreadable or awaiting copy.
 *
 * Rendering is not sending: securityFirmsSendBlock still refuses every
 * Security Firms Campaign lead, and the agent has no Security Firms branch.
 * Used for review and for checking stored assignments against the dry run.
 */

const { SECURITY_FIRMS, isSecurityFirmsMarked, securityFirmsRenderProblem } = require('./security-firms-campaign');
const { readSecurityFirmsProfile } = require('./security-firms-profile');
const { renderSecurityFirmsCopy, sfCopyProblem } = require('./security-firms-copy');
const { appendStaffingComplianceFooter, staffingSenderIdentity, staffingComplianceError } = require('./staffing-compliance');

function renderSecurityFirmsEmail(lead = {}, step = 1, options = {}) {
  if (!isSecurityFirmsMarked(lead)) throw new Error('Security Firms Campaign lead required');
  const read = readSecurityFirmsProfile(lead, { campaignId: SECURITY_FIRMS.id });
  if (!read.ok) throw new Error(`Security Firms Campaign Email ${step} refused: ${read.reason}${read.detail ? ` (${read.detail})` : ''}`);
  if (read.awaitingCopy) throw new Error(`Security Firms Campaign Email ${step} refused: the lead is awaiting copy`);
  const problem = securityFirmsRenderProblem(read);
  if (problem) throw new Error(`Security Firms Campaign Email ${step} refused: ${problem}`);
  const identity = staffingSenderIdentity(options.env || process.env, options);
  const rendered = renderSecurityFirmsCopy({
    copyVersion: read.copyVersion, step, vars: read.vars,
    appendFooter: body => appendStaffingComplianceFooter(body, identity, { includeWebsite: false }),
  });
  return { subject: step === 1 ? rendered.subject : null, approvedSubject: rendered.subject, body: rendered.body, core: rendered.core,
    step, campaignId: SECURITY_FIRMS.id, copyVariant: read.variant, copyVersion: read.copyVersion,
    openerRule: read.vars.opener_rule, tier: read.vars.tier, copyVersionReason: 'pinned_on_profile' };
}

/** Why an assembled Security Firms Campaign email may not be sent, or null. */
function validateSecurityFirmsEmail({ subject, body, core, leadId, step = 1 } = {}) {
  return sfCopyProblem({ subject: subject || '', body: core || '', step }) || staffingComplianceError(body, { leadId });
}

module.exports = { renderSecurityFirmsEmail, validateSecurityFirmsEmail };
