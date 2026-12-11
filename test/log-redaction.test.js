'use strict';
// Security audit 2026-12-06, M5: lead email addresses must not reach the
// production process logs. Addresses here are synthetic (example.* domains).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  emailTag, redactEmails, redactionWanted, ownDomains, installStreamRedaction,
} = require('../integrations/log-redaction');

function fakeStream() {
  const written = [];
  return { written, write(chunk, ...rest) { written.push(chunk); const cb = rest.find(a => typeof a === 'function'); if (cb) cb(); return true; } };
}

test('addresses are masked to a stable tag; the domain stays', () => {
  const line = '[Suppression] + Jane.Doe@acme-example.com (unsubscribe_request)';
  const out = redactEmails(line);
  assert.ok(!out.includes('Jane.Doe'), 'the local part is gone');
  assert.match(out, /\[e:[0-9a-f]{8}\]@acme-example\.com \(unsubscribe_request\)$/);
  assert.equal(out, redactEmails(line), 'the tag is stable, so one lead can be followed');
  assert.equal(emailTag('Jane.Doe@acme-example.com'), emailTag(' jane.doe@ACME-EXAMPLE.com '),
    'the tag ignores case and surrounding space');
  assert.ok(out.includes(`[e:${emailTag('jane.doe@acme-example.com')}]`));
});

test('several addresses on a line are all masked; other text is untouched', () => {
  const out = redactEmails('to a@one.example.org, b.c@two.example.net; ok');
  assert.ok(!/\ba@|b\.c@/.test(out));
  assert.match(out, /^to \[e:[0-9a-f]{8}\]@one\.example\.org, \[e:[0-9a-f]{8}\]@two\.example\.net; ok$/);
});

test('package specs, scoped names and plain text are not mistaken for addresses', () => {
  for (const text of ['axios@1.18.1', 'npm i @anthropic-ai/sdk', 'no at sign here', 'user@localhost', '']) {
    assert.equal(redactEmails(text), text);
  }
});

test('our own sender domains stay readable', () => {
  const keep = ownDomains(['owner@sender-example.com', '', null, 'second@other-sender.example']);
  assert.deepEqual([...keep].sort(), ['other-sender.example', 'sender-example.com']);
  const out = redactEmails('owner@sender-example.com sent to lead@prospect-example.com', keep);
  assert.match(out, /^owner@sender-example\.com sent to \[e:[0-9a-f]{8}\]@prospect-example\.com$/);
});

test('masking is on in Railway, off locally, and can be switched either way', () => {
  assert.equal(redactionWanted({ RAILWAY_ENVIRONMENT: 'production' }), true);
  assert.equal(redactionWanted({}), false);
  assert.equal(redactionWanted({ RAILWAY_ENVIRONMENT: 'production', LOG_EMAIL_REDACTION: 'off' }), false);
  assert.equal(redactionWanted({ LOG_EMAIL_REDACTION: 'on' }), true);
});

test('the stream wrapper masks strings and whole UTF-8 buffers, and keeps write semantics', () => {
  const stream = fakeStream();
  const result = installStreamRedaction({ env: { LOG_EMAIL_REDACTION: 'on' }, streams: [stream], keepEmails: ['me@own-example.com'] });
  assert.deepEqual(result, { installed: true, keptDomains: 1 });
  let called = false;
  assert.equal(stream.write('lead@prospect-example.com via me@own-example.com\n', 'utf8', () => { called = true; }), true);
  assert.ok(called, 'the callback still runs');
  stream.write(Buffer.from('café lead@prospect-example.com\n', 'utf8'));
  assert.match(stream.written[0], /^\[e:[0-9a-f]{8}\]@prospect-example\.com via me@own-example\.com\n$/);
  assert.match(stream.written[1].toString('utf8'), /^café \[e:[0-9a-f]{8}\]@prospect-example\.com\n$/);

  // A chunk that ends inside a multi-byte character is passed through whole,
  // never corrupted.
  const split = Buffer.from('x@prospect-example.com é', 'utf8').subarray(0, -1);
  stream.write(split);
  assert.ok(stream.written[2].equals(split));

  // Installing twice does not double-wrap.
  assert.deepEqual(installStreamRedaction({ env: { LOG_EMAIL_REDACTION: 'on' }, streams: [stream] }), { installed: false, keptDomains: 0 });
});

test('the wrapper is not installed outside production unless asked', () => {
  const stream = fakeStream();
  const original = stream.write;
  assert.deepEqual(installStreamRedaction({ env: {}, streams: [stream] }), { installed: false });
  assert.equal(stream.write, original);
});

test('server.js installs the masking at boot', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  assert.match(src, /require\('\.\/integrations\/log-redaction'\)\.installStreamRedaction\(\{ keepEmails \}\)/);
});
