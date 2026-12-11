'use strict';

// Re-engagement Staffing Campaign copy (owner brief 2026-12-10). Pins: the owner's
// exact wording (v1), the two merge values and their fallbacks ("hey there,",
// "your area"), no company merge field, lowercase templates, Email 1 alone
// signed "Deins", and the values derived from a source lead's stored fields.

const crypto = require('node:crypto');
const test = require('node:test');
const assert = require('node:assert/strict');

const copy = require('../integrations/reengagement-staffing-copy');
const { appendStaffingComplianceFooter, staffingSenderIdentity, staffingComplianceError } = require('../integrations/staffing-compliance');

const render = (step, vars) => copy.renderReengagementStaffingCopy({ copyVersion: 'v1', step, vars });

test('RS-C1 Email 1 is the owner\'s exact text with the approved subject', () => {
  const out = render(1, { first_name: 'Dana', metro: 'columbus' });
  assert.equal(out.subject, 'employer meetings in q1');
  assert.equal(out.core, [
    'hey Dana,',
    '',
    'reached out in the fall about booking employer meetings for you. probably got buried, no worries.',
    '',
    'we\'ve changed how we do it. we book you 15 meetings with employers hiring the roles you already place, over the next 90 days. if we don\'t hit 15, you\'re refunded for every one we miss.',
    '',
    'we handle the outreach and every reply, you just show up and pitch.',
    '',
    'open to a quick chat?',
    '',
    'Deins',
  ].join('\n'));
});

test('RS-C2 Email 2 prints the metro in the p.s. and carries no sign-off', () => {
  const out = render(2, { first_name: 'Dana', metro: 'columbus' });
  assert.equal(out.core, [
    'hey Dana, following up on this.',
    '',
    'we find employers in your area with open job posts for the roles you staff, and reach the people who pick staffing vendors.',
    '',
    'we only count meetings with employers that have open roles and actually show up. come up short of 15, you get refunded the difference.',
    '',
    'worth a look?',
    '',
    'p.s. not sure there\'s enough demand in columbus? reply "more info" and i\'ll show you how many employers are hiring your roles there.',
  ].join('\n'));
  assert.ok(!out.core.includes('Deins'));
});

test('RS-C3 Email 3 is the short close with no sign-off', () => {
  const out = render(3, { first_name: 'Dana', metro: 'columbus' });
  assert.equal(out.core, 'hey Dana, closing the loop.\n\nis landing new employer accounts a priority for q1? a "yes" or "no" is all i need.');
});

test('RS-C4 a missing first name greets "hey there," in every email; a missing metro reads "your area"', () => {
  assert.ok(render(1, { first_name: '', metro: 'your area' }).core.startsWith('hey there,\n\n'));
  assert.ok(render(2, { first_name: '', metro: 'your area' }).core.startsWith('hey there, following up on this.'));
  assert.ok(render(2, { first_name: '', metro: 'your area' }).core.includes('enough demand in your area?'));
  assert.ok(render(3, { first_name: '', metro: 'your area' }).core.startsWith('hey there, closing the loop.'));
});

test('RS-C5 values that cannot fill the copy are refused, never printed', () => {
  for (const bad of ['j.', 'J', 'JONATHAN', 'Dana Smith', 'dana', '{{first_name}}']) {
    assert.ok(copy.copyVarsProblem({ first_name: bad, metro: 'your area' }), bad);
    assert.throws(() => render(1, { first_name: bad, metro: 'your area' }));
  }
  for (const ok of ['TJ', 'J.J.', 'Mary-Ann', "O'Neil"]) assert.equal(copy.copyVarsProblem({ first_name: ok, metro: 'your area' }), null, ok);
  for (const bad of ['', 'Columbus', 'greater chicago area', 'dallas metro', 'a very long city name that overflows', 'columbus, oh']) {
    assert.ok(copy.copyVarsProblem({ first_name: '', metro: bad }), bad);
  }
  assert.throws(() => copy.renderReengagementStaffingCopy({ copyVersion: 'v2', step: 1, vars: { metro: 'your area' } }), /does not exist/);
  assert.throws(() => render(4, { metro: 'your area' }), /no Email 4/);
});

test('RS-C6 templates: lowercase, only first_name and metro, no company field; Email 1 alone is signed', () => {
  const v1 = copy.copyVersionText('v1');
  const all = [v1.subject, ...Object.values(v1.emails)].join('\n');
  assert.deepEqual([...new Set([...all.matchAll(/{{\s*(\w+)\s*}}/g)].map(m => m[1]))].sort(), ['first_name', 'metro']);
  assert.ok(!/company/i.test(all));
  assert.equal(all.replace('\n\nDeins', ''), all.replace('\n\nDeins', '').toLowerCase());
  assert.ok(v1.emails[1].endsWith('\n\nDeins'));
  assert.ok(!v1.emails[2].includes('Deins') && !v1.emails[3].includes('Deins'));
  assert.equal(copy.currentCopyVersion(), 'v1');
  assert.deepEqual(copy.CADENCE_BUSINESS_DAYS, { 1: 0, 2: 3, 3: 4 });
});

test('RS-C7 values derived from a source lead\'s stored name and location', () => {
  assert.equal(copy.firstNameFromContactName('Dana Smith'), 'Dana');
  assert.equal(copy.firstNameFromContactName('P Smith'), '');
  assert.equal(copy.firstNameFromContactName(''), '');
  assert.equal(copy.metroFromLocation('Columbus, Ohio, United States'), 'columbus');
  assert.equal(copy.metroFromLocation('Grand Rapids, MI'), 'grand rapids');
  assert.equal(copy.metroFromLocation('Greenville'), 'greenville');
  assert.equal(copy.metroFromLocation('New York, New York, United States'), 'new york');
  assert.equal(copy.metroFromLocation('Cranbury Township, New Jersey, United States'), 'cranbury');
  assert.equal(copy.metroFromLocation('Ohio, United States'), 'your area');
  assert.equal(copy.metroFromLocation('New York'), 'your area');
  assert.equal(copy.metroFromLocation('United States'), 'your area');
  assert.equal(copy.metroFromLocation(''), 'your area');
  assert.deepEqual(copy.parseLocation('Columbus, Ohio, United States'), { city: 'Columbus', state: 'OH' });
  assert.deepEqual(copy.parseLocation('Ohio, United States'), { city: '', state: 'OH' });
});

test('RS-C8 with the ScaleLab compliance footer every email passes the staffing compliance check', () => {
  const identity = staffingSenderIdentity({ COMMERCIAL_MAILING_ADDRESS: '1 Test Street, Testville' });
  for (const step of copy.STEPS) {
    const out = copy.renderReengagementStaffingCopy({ copyVersion: 'v1', step, vars: { first_name: '', metro: 'your area' },
      appendFooter: body => appendStaffingComplianceFooter(body, identity, { includeWebsite: false }) });
    assert.equal(staffingComplianceError(out.body), null, `Email ${step}`);
    assert.ok(out.body.startsWith(out.core));
  }
});

test('RS-C9 copy v1 is locked (owner 2026-12-11): its exact text is pinned and it stays the only version', () => {
  const sha = value => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
  assert.equal(sha(copy.RS_COPY.versions.v1), 'a154df27a8df410b994e0bed77695521a894a975465068883149e27a8926f836',
    'copy v1 is locked: never edit it; add a new version beside it with the owner\'s approval');
  assert.equal(copy.RS_COPY.current, 'v1');
  assert.deepEqual(Object.keys(copy.RS_COPY.versions), ['v1']);
  assert.ok(Object.isFrozen(copy.RS_COPY.versions.v1) && Object.isFrozen(copy.RS_COPY.versions.v1.emails));
});
