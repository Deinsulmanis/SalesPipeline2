'use strict';

// A lead of a campaign whose queue is open but whose sending is paused
// (Commercial Roofing, Insurance Campaign 1, Security Firms; see
// docs/campaign-queue-open.md). Read from the campaign marker and live flag
// only, because the dashboard snapshot omits the sealed profile.
//
// Two readers: the Send Monitor (such a lead is no expected send) and inbox
// admission in sender-balance.js (such a lead is still work an inbox holds).

const { isInsuranceMarked, insuranceC1Live } = require('./insurance-campaign');
const { isCommercialRoofingMarked, commercialRoofingLive } = require('./commercial-roofing-campaign');
const { isSecurityFirmsMarked, securityFirmsLive } = require('./security-firms-campaign');

function sendingPausedCampaign(lead) {
  return (isInsuranceMarked(lead) && !insuranceC1Live())
    || (isCommercialRoofingMarked(lead) && !commercialRoofingLive())
    || (isSecurityFirmsMarked(lead) && !securityFirmsLive());
}

module.exports = { sendingPausedCampaign };
