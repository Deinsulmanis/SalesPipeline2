'use strict';

// Security audit 2026-12-06 (M11): toRawMessage copies inbound Subject,
// Message-ID and References values into replies. A CR or LF in any of them
// must never start a new header line.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const agent = fs.readFileSync(path.join(__dirname, '..', 'outreach-agent.js'), 'utf8');
const slice = (from, to) => {
  const start = agent.indexOf(from);
  assert.ok(start >= 0, `${from} present`);
  return agent.slice(start, agent.indexOf(to, start));
};
const source = [
  slice('function encodeHeaderValue(', '\nfunction '),
  slice('function headerLine(', '\nfunction toRawMessage('),
  slice('function toRawMessage(', '\nasync function sendEmail('),
].join('\n');
const toRawMessage = new Function('FROM_EMAIL', 'FROM_NAME', 'require', `${source}\nreturn toRawMessage;`)(
  'owner@scalelab.example', 'Owner', require);
const decode = raw => Buffer.from(raw.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
const headerBlock = raw => decode(raw).split('\r\n\r\n')[0].split('\r\n');

test('CR/LF in a copied Subject, In-Reply-To, References or Message-ID cannot add a header', () => {
  const raw = toRawMessage({
    to: 'pat@agency.example',
    subject: 'Re: hello\r\nBcc: attacker@evil.example',
    inReplyTo: '<a@agency.example>\nBcc: attacker@evil.example',
    references: '<x@scalelab.example>\r\n <a@agency.example>\rBcc: attacker@evil.example',
    messageId: '<m@scalelab.example>\r\nX-Injected: 1',
    body: 'Thanks.',
  });
  const lines = headerBlock(raw);
  assert.equal(lines.some(line => /^Bcc:/i.test(line)), false);
  assert.equal(lines.some(line => /^X-Injected:/i.test(line)), false);
  assert.ok(lines.includes('Subject: Re: hello Bcc: attacker@evil.example'));
  assert.ok(lines.includes('References: <x@scalelab.example>  <a@agency.example> Bcc: attacker@evil.example'));
});

test('To, From name and extra headers are single lines too', () => {
  const raw = toRawMessage({
    to: 'pat@agency.example\r\nCc: someone@evil.example', fromName: 'Owner\nReply-To: evil@evil.example',
    fromEmail: 'owner@scalelab.example', subject: 'Hi', body: 'x',
    extraHeaders: ['List-Unsubscribe: <mailto:u@scalelab.example>\r\nBcc: x@evil.example'],
  });
  const names = headerBlock(raw).map(line => line.split(':')[0]);
  assert.deepEqual(names.filter(name => /^(Cc|Bcc|Reply-To)$/i.test(name)), []);
});

test('ordinary messages are unchanged', () => {
  const raw = toRawMessage({
    to: 'pat@agency.example', fromName: 'Owner', fromEmail: 'owner@scalelab.example',
    subject: 'Employer accounts', inReplyTo: '<a@agency.example>', references: '<x@scalelab.example> <a@agency.example>',
    body: 'Line one\r\nLine two',
  });
  const text = decode(raw);
  assert.match(text, /^From: Owner <owner@scalelab\.example>\r\nTo: pat@agency\.example\r\nSubject: Employer accounts\r\n/);
  assert.match(text, /\r\nIn-Reply-To: <a@agency\.example>\r\nReferences: <x@scalelab\.example> <a@agency\.example>\r\n\r\nLine one\r\nLine two$/);
});
