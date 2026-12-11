'use strict';
// Security audit 2026-12-06: the small fixes (L4, L9, L13, L14, L20), pinned so
// they are not quietly undone.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { createAuthAttemptGuard } = require('../integrations/dashboard-auth');

const root = path.join(__dirname, '..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8').split('\r\n').join('\n');
// A child env with no credentials, so nothing can reach a real service.
const bareEnv = () => ({ PATH: process.env.PATH });
const run = (script, args = [], env = bareEnv()) => spawnSync(process.execPath, [path.join(root, script), ...args],
  { cwd: root, env, encoding: 'utf8', timeout: 20000 });

test('L4: the login-attempt map is bounded and swept; blocking per client is unchanged', () => {
  let clock = 0;
  const logs = [];
  const guard = createAuthAttemptGuard({ now: () => clock, maxKeys: 50, globalAlertFailures: 30, log: m => logs.push(m) });
  for (let i = 0; i < 200; i++) guard.recordFailure(`10.0.0.${i}`);
  assert.ok(guard.size() <= 50, `the map stays bounded (${guard.size()})`);
  assert.equal(logs.length, 1, 'a burst across clients is logged once per window');
  assert.match(logs[0], /failed dashboard logins across \d+ client\(s\)/);

  // One client still blocks after ten failures, exactly as before.
  for (let i = 0; i < 9; i++) assert.equal(guard.recordFailure('203.0.113.9').blocked, false);
  assert.equal(guard.recordFailure('203.0.113.9').blocked, true);
  assert.equal(guard.inspect('198.51.100.1').blocked, false, 'no global lockout: other clients are unaffected');

  // Expired entries are swept once the window and block have passed.
  clock += 11 * 60 * 1000;
  for (let i = 0; i < 60; i++) guard.recordFailure(`192.0.2.${i}`);
  assert.ok(guard.size() <= 50);
  assert.equal(guard.inspect('203.0.113.9').blocked, false, 'a block expires');
});

test('L9: lead import and the Smartlead push read Suppression strictly', () => {
  const server = read('server.js');
  const importRoute = server.slice(server.indexOf("app.post('/api/coldemail/import'"),
    server.indexOf('// A board lead and its ColdEmail row are separate records'));
  assert.match(importRoute, /const suppressedEmails = await loadSuppressionEmails\(\);/);
  assert.doesNotMatch(importRoute, /loadSuppressedEmails\(\)/, 'the lenient loader treats a failed read as empty');
  const push = server.slice(server.indexOf("app.post('/api/integrations/smartlead/campaigns/:internalCampaignId/leads/:leadId'"));
  assert.match(push.slice(0, push.indexOf('\n});')), /const suppressed = await loadSuppressionEmails\(\);/);
});

test('L13: get-token.js writes token.json owner-only', () => {
  assert.match(read('get-token.js'), /fs\.writeFileSync\(TOKEN_PATH, JSON\.stringify\(tokens, null, 2\), \{ mode: 0o600 \}\);\n\s*fs\.chmodSync\(TOKEN_PATH, 0o600\);/);
});

test('L14: mark-bounced.js is dry run by default, keeps no addresses, and refuses when Supabase is canonical', () => {
  const src = read('mark-bounced.js');
  assert.doesNotMatch(src, /'[^'\s]+@[^'\s]+\.[a-z]{2,}'/i, 'no address literals in the script');
  const usage = run('mark-bounced.js');
  assert.equal(usage.status, 2);
  assert.match(usage.stderr, /Name at least one address/);
  const refused = run('mark-bounced.js', ['--email=bounced@example.com', '--apply'], { ...bareEnv(), SUPABASE_OUTREACH_WRITES: 'supabase' });
  assert.equal(refused.status, 2);
  assert.match(refused.stderr, /Refusing --apply/);
  assert.match(src, /if \(!APPLY\) \{\n\s*console\.log\(`DRY RUN/);
  assert.ok(src.indexOf('if (!APPLY) {') < src.indexOf('await ensureSuppressionSheet();'), 'the dry run stops before any write');
});

test('L14: migrate-suppression.js writes only with --apply', () => {
  assert.match(read('migrate-suppression.js'), /const DRY = !process\.argv\.includes\('--apply'\) \|\| process\.argv\.includes\('--dry'\);/);
});

test('L14: the restock command line is a dry run without --apply; the weekly job is unchanged', () => {
  const dry = run('scripts/scalelab-sample-employers-restock.js');
  assert.equal(dry.status, 0);
  assert.match(dry.stdout, /^DRY RUN: would make up to 300 GetLeads search_jobs call/);
  assert.match(read('server.js'), /require\('\.\/scripts\/scalelab-sample-employers-restock'\)\.runRestock\(\)/);
});

test('L20: script output folders are git-ignored', () => {
  const ignore = read('.gitignore').split('\n').map(line => line.trim());
  assert.ok(ignore.includes('outputs/'));
  assert.ok(ignore.includes('runs-private/'));
});
