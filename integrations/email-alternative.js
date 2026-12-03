'use strict';

const { randomUUID } = require('node:crypto');

function buildMultipartAlternative(text, html) {
  const boundary = `scalelab-${randomUUID()}`;
  const encode = value => Buffer.from(String(value), 'utf8').toString('base64').match(/.{1,76}/g)?.join('\r\n') || '';
  return {
    contentType: `multipart/alternative; boundary="${boundary}"`,
    body: [
      `--${boundary}`, 'Content-Type: text/plain; charset="UTF-8"', 'Content-Transfer-Encoding: base64', '', encode(text),
      `--${boundary}`, 'Content-Type: text/html; charset="UTF-8"', 'Content-Transfer-Encoding: base64', '', encode(html),
      `--${boundary}--`, '',
    ].join('\r\n'),
  };
}

const base64Lines = buffer => buffer.toString('base64').match(/.{1,76}/g)?.join('\r\n') || '';
const SAFE_FILENAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,120}\.pdf$/;

/**
 * multipart/mixed: the message text (plain, or plain + html as
 * multipart/alternative) followed by file attachments. Attachments are PDF
 * only, with a plain ASCII file name, so no header needs encoding.
 * attachments: [{ filename, content: Buffer, contentType: 'application/pdf' }]
 */
function buildMultipartMixed(text, html, attachments = []) {
  if (!attachments.length) throw new Error('multipart/mixed needs at least one attachment');
  const boundary = `scalelab-mixed-${randomUUID()}`;
  const inner = html ? buildMultipartAlternative(text, html) : null;
  const parts = [];
  if (inner) parts.push(`--${boundary}`, `Content-Type: ${inner.contentType}`, '', inner.body.replace(/\r\n$/, ''));
  else parts.push(`--${boundary}`, 'Content-Type: text/plain; charset="UTF-8"', 'Content-Transfer-Encoding: base64', '',
    base64Lines(Buffer.from(String(text), 'utf8')));
  for (const file of attachments) {
    if (file.contentType !== 'application/pdf' || !SAFE_FILENAME.test(String(file.filename || ''))) {
      throw new Error('attachment must be a PDF with a plain file name');
    }
    if (!Buffer.isBuffer(file.content) || !file.content.length) throw new Error('attachment content is empty');
    parts.push(`--${boundary}`, `Content-Type: application/pdf; name="${file.filename}"`,
      `Content-Disposition: attachment; filename="${file.filename}"`, 'Content-Transfer-Encoding: base64', '',
      base64Lines(file.content));
  }
  parts.push(`--${boundary}--`, '');
  return { contentType: `multipart/mixed; boundary="${boundary}"`, body: parts.join('\r\n') };
}

const encodeHeader = value => (/^[\x20-\x7e]*$/.test(value) ? value : `=?UTF-8?B?${Buffer.from(value, 'utf8').toString('base64')}?=`);
const ADDRESS = /^[^\s<>@,;"]+@[^\s<>@,;"]+\.[A-Za-z]{2,}$/;
const MESSAGE_ID = /^<[^<>\s]+>$/;

/**
 * base64url RFC 822 message with attachments, for a Gmail DRAFT (the
 * Insurance Campaign 1 sample list). In-Reply-To / References only when the
 * draft answers a message in an existing thread.
 */
function buildDraftRawWithAttachments({ fromEmail, fromName = '', to, subject, body, html = null, inReplyTo = '', references = '', attachments }) {
  if (!ADDRESS.test(String(fromEmail || '')) || !ADDRESS.test(String(to || ''))) throw new Error('draft needs a valid From and To address');
  if (/[\r\n]/.test(`${subject}${fromName}`)) throw new Error('draft header contains a line break');
  const mixed = buildMultipartMixed(body, html, attachments);
  const headers = [`From: ${fromName ? `${encodeHeader(String(fromName))} ` : ''}<${fromEmail}>`, `To: ${to}`,
    `Subject: ${encodeHeader(String(subject || ''))}`, 'MIME-Version: 1.0', `Content-Type: ${mixed.contentType}`];
  if (inReplyTo) {
    if (!MESSAGE_ID.test(inReplyTo)) throw new Error('In-Reply-To must be an RFC Message-ID');
    const chain = String(references || '').split(/\s+/).filter(item => MESSAGE_ID.test(item));
    if (!chain.includes(inReplyTo)) chain.push(inReplyTo);
    headers.push(`In-Reply-To: ${inReplyTo}`, `References: ${chain.join(' ')}`);
  }
  return Buffer.from(`${headers.join('\r\n')}\r\n\r\n${mixed.body}`).toString('base64')
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

module.exports = { buildMultipartAlternative, buildMultipartMixed, buildDraftRawWithAttachments };
