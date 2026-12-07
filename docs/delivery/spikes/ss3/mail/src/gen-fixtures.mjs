// Synthetic mail fixture generator. No real mail; every address is example.* and every body is invented.
import { mkdirSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const CRLF = '\r\n';
const b64 = (buf) => Buffer.from(buf).toString('base64').replace(/.{1,76}/g, '$&' + CRLF).trimEnd();

export function plainText() {
  return [
    'From: Alice Example <alice@example.org>', 'To: save@example.net', 'Subject: Plain note',
    'Message-ID: <plain-1@example.org>', 'Date: Mon, 07 Dec 2026 10:00:00 +0000',
    'MIME-Version: 1.0', 'Content-Type: text/plain; charset=utf-8', 'Content-Transfer-Encoding: 7bit', '',
    'Remember to read the RFC 6376 section on canonicalization.', '',
  ].join(CRLF);
}

export function alternativeHtml() {
  return [
    'From: Bob <bob@example.org>', 'To: save@example.net', 'Subject: Newsletter',
    'Message-ID: <alt-1@example.org>', 'MIME-Version: 1.0',
    'Content-Type: multipart/alternative; boundary="ALT"', '',
    '--ALT', 'Content-Type: text/plain; charset=utf-8', '', 'Hello plain', '',
    '--ALT', 'Content-Type: text/html; charset=utf-8', 'Content-Transfer-Encoding: quoted-printable', '',
    '<html><body><h1>Hello =E2=9C=93</h1><p>HTML body</p></body></html>', '',
    '--ALT--', '',
  ].join(CRLF);
}

export function inlineCidAndPdf() {
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
  const pdf = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n');
  return [
    'From: Carol <carol@example.org>', 'To: save@example.net', 'Subject: Report with logo',
    'Message-ID: <cid-1@example.org>', 'MIME-Version: 1.0',
    'Content-Type: multipart/mixed; boundary="MIX"', '',
    '--MIX', 'Content-Type: multipart/related; boundary="REL"', '',
    '--REL', 'Content-Type: text/html; charset=utf-8', '',
    '<p>Logo: <img src="cid:logo@example.org"> end</p>', '',
    '--REL', 'Content-Type: image/png; name="logo.png"', 'Content-Transfer-Encoding: base64',
    'Content-ID: <logo@example.org>', 'Content-Disposition: inline; filename="logo.png"', '', b64(png), '',
    '--REL--', '',
    '--MIX', 'Content-Type: application/pdf; name="report.pdf"', 'Content-Transfer-Encoding: base64',
    'Content-Disposition: attachment; filename="report.pdf"', '', b64(pdf), '',
    '--MIX--', '',
  ].join(CRLF);
}

// Build a message with raw (non-UTF-8) bytes in the body.
function rawBodyMessage(charset, bodyBytes, subjectEncoded) {
  const head = [
    'From: Dave <dave@example.org>', 'To: save@example.net', `Subject: ${subjectEncoded}`,
    `Message-ID: <cs-${charset}@example.org>`, 'MIME-Version: 1.0',
    `Content-Type: text/plain; charset=${charset}`, 'Content-Transfer-Encoding: 8bit', '', '',
  ].join(CRLF);
  return Buffer.concat([Buffer.from(head, 'latin1'), Buffer.from(bodyBytes), Buffer.from(CRLF)]);
}
// "Cafe resume" with accents in ISO-8859-1: caf(E9) r(E9)sum(E9)
export const latin1 = () => rawBodyMessage('ISO-8859-1', [0x43,0x61,0x66,0xe9,0x20,0x72,0xe9,0x73,0x75,0x6d,0xe9], '=?ISO-8859-1?Q?Caf=E9?=');
// Konnichiwa in Shift_JIS: 82B1 82F1 82C9 82BF 82CD
export const shiftJis = () => rawBodyMessage('Shift_JIS', [0x82,0xb1,0x82,0xf1,0x82,0xc9,0x82,0xbf,0x82,0xcd], '=?Shift_JIS?B?grGC8YLJgr+CzQ==?=');
// "Marhaba" in windows-1256: E3 D1 CD C8 C7
export const win1256 = () => rawBodyMessage('windows-1256', [0xe3,0xd1,0xcd,0xc8,0xc7], '=?windows-1256?B?49HNyMc=?=');

export function rfc2047Headers() {
  return [
    'From: =?UTF-8?B?SsO8cmdlbiBNw7xsbGVy?= <juergen@example.org>',
    'To: =?UTF-8?Q?Zo=C3=AB_Example?= <zoe@example.org>, save@example.net',
    'Subject: =?UTF-8?B?8J+RiyBIZWxsbw==?= =?ISO-8859-1?Q?caf=E9?= =?UTF-8?Q?_ok?=',
    'Message-ID: <rfc2047@example.org>', 'MIME-Version: 1.0', 'Content-Type: text/plain; charset=utf-8', '', 'body', '',
  ].join(CRLF);
}

export function nestedRfc822() {
  const inner = ['From: Inner <inner@example.org>', 'To: x@example.org', 'Subject: Inner forwarded',
    'Message-ID: <inner@example.org>', 'Content-Type: text/plain; charset=utf-8', '', 'inner body', ''].join(CRLF);
  return [
    'From: Eve <eve@example.org>', 'To: save@example.net', 'Subject: Fwd: Inner forwarded',
    'Message-ID: <nested@example.org>', 'MIME-Version: 1.0',
    'Content-Type: multipart/mixed; boundary="N"', '',
    '--N', 'Content-Type: text/plain', '', 'see attached', '',
    '--N', 'Content-Type: message/rfc822; name="forward.eml"', 'Content-Disposition: attachment; filename="forward.eml"', '', inner,
    '--N--', '',
  ].join(CRLF);
}

export function truncatedMime() {
  const full = alternativeHtml();
  return full.slice(0, Math.floor(full.length * 0.85)); // cut mid-part, no closing boundary
}

export function malformedMime() {
  return ['From: <<<broken', 'Content-Type: multipart/mixed; boundary=', 'Subject: ' + 'x'.repeat(100),
    ' continuation without folding rules ', '', '--', 'garbage \u0000\u0001', '--BOUNDARY-never-declared--', ''].join(CRLF);
}

export function big25MiB() {
  const target = 25 * 1024 * 1024;
  const head = ['From: Big <big@example.org>', 'To: save@example.net', 'Subject: Max size', 'Message-ID: <big@example.org>',
    'MIME-Version: 1.0', 'Content-Type: multipart/mixed; boundary="BIG"', '', '--BIG', 'Content-Type: text/plain', '', 'attached', '',
    '--BIG', 'Content-Type: application/octet-stream; name="blob.bin"', 'Content-Transfer-Encoding: base64',
    'Content-Disposition: attachment; filename="blob.bin"', '', ''].join(CRLF);
  const tail = CRLF + '--BIG--' + CRLF;
  // each 76-char line carries 57 raw bytes and takes 78 bytes
  const lines = Math.floor((target - head.length - tail.length) / 78);
  const raw = randomBytes(lines * 57);
  const body = Buffer.from(raw.toString('base64').replace(/.{76}/g, '$&' + CRLF));
  return Buffer.concat([Buffer.from(head), body, Buffer.from(tail)]);
}

export function bombNestedMultiparts(depth = 5000) {
  let s = 'From: bomb@example.org' + CRLF + 'Subject: nested' + CRLF + 'MIME-Version: 1.0' + CRLF + 'Content-Type: multipart/mixed; boundary="b0"' + CRLF + CRLF;
  for (let i = 0; i < depth; i++) {
    s += `--b${i}${CRLF}Content-Type: multipart/mixed; boundary="b${i + 1}"${CRLF}${CRLF}`;
  }
  s += `--b${depth}${CRLF}Content-Type: text/plain${CRLF}${CRLF}leaf${CRLF}`;
  return s;
}

export function bombHeaders(n = 100000) {
  const parts = ['From: bomb@example.org', 'Subject: header flood', 'MIME-Version: 1.0'];
  for (let i = 0; i < n; i++) parts.push(`X-H${i}: v`);
  parts.push('Content-Type: text/plain', '', 'body', '');
  return parts.join(CRLF);
}

export function bombWideParts(n = 100000) {
  let s = 'From: bomb@example.org' + CRLF + 'MIME-Version: 1.0' + CRLF + 'Content-Type: multipart/mixed; boundary="W"' + CRLF + CRLF;
  for (let i = 0; i < n; i++) s += `--W${CRLF}Content-Type: text/plain${CRLF}${CRLF}p${CRLF}`;
  return s + '--W--' + CRLF;
}

export function bombRfc822Chain(n = 2000) {
  // message/rfc822 inside message/rfc822 ... n deep
  let inner = 'Subject: leaf\r\nContent-Type: text/plain\r\n\r\nleaf\r\n';
  for (let i = 0; i < n; i++) inner = `Subject: l${i}\r\nContent-Type: message/rfc822\r\n\r\n${inner}`;
  return 'From: bomb@example.org\r\nMIME-Version: 1.0\r\nContent-Type: message/rfc822\r\n\r\n' + inner;
}

export function bombLongLine(mib = 20) {
  // one 20 MiB header line, never terminated
  return 'Subject: ' + 'A'.repeat(mib * 1024 * 1024);
}

export const FIXTURES = {
  'plain-text': plainText, 'alternative-html': alternativeHtml, 'inline-cid-pdf': inlineCidAndPdf,
  'iso-8859-1': latin1, 'shift-jis': shiftJis, 'windows-1256': win1256, 'rfc2047-headers': rfc2047Headers,
  'nested-rfc822': nestedRfc822, truncated: truncatedMime, malformed: malformedMime, 'big-25MiB': big25MiB,
  'bomb-nested-5000': () => bombNestedMultiparts(5000), 'bomb-headers-100k': () => bombHeaders(100000),
  'bomb-wide-100k-parts': () => bombWideParts(100000), 'bomb-rfc822-2000': () => bombRfc822Chain(2000),
  'bomb-longline-20MiB': () => bombLongLine(20),
};

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const dir = join(dirname(fileURLToPath(import.meta.url)), '..', 'out', 'fixtures');
  mkdirSync(dir, { recursive: true });
  for (const [name, fn] of Object.entries(FIXTURES)) {
    const v = fn();
    const buf = Buffer.isBuffer(v) ? v : Buffer.from(v, 'latin1');
    writeFileSync(join(dir, name + '.eml'), buf);
    console.log(name.padEnd(24), String(buf.length).padStart(10), 'bytes');
  }
}
