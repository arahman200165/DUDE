import test from 'node:test';
import assert from 'node:assert/strict';
import { sanitizeMailHtml as S } from '../src/sanitize-mail-html.mjs';

const clean = (h, o) => S(h, o);
const noExec = (html) => { assert.doesNotMatch(html, /<script|<style|<iframe|<form|<object|<embed|<meta|<link|<base|<svg|<math|\son\w+\s*=|javascript:|vbscript:|expression\(|http-equiv/i, html); };

test('strips script/style/iframe/form/object/embed/meta refresh/link/base and keeps text', () => {
  const r = clean('<meta http-equiv="refresh" content="0;url=https://evil.example"><style>body{background:url(https://evil.example/x)}</style><base href="https://evil.example/"><link rel=stylesheet href=https://evil.example/s.css><form action="https://evil.example"><input name=p><button>go</button></form><iframe src="https://evil.example"></iframe><object data="x.swf"></object><embed src="x.swf"><script>alert(1)</script><p>kept text</p>');
  noExec(r.html); assert.match(r.html, /kept text/);
});
test('event handlers are stripped on every element', () => {
  const r = clean('<p onclick="x()" onmouseover=x()>a</p><img src="data:image/png;base64,AAAA" onerror="x()" onload="x()"><div onfocus=x() autofocus tabindex=0>b</div><body onload=x()><details open ontoggle=x()>c</details>');
  noExec(r.html);
});
test('javascript:, vbscript: and data: links lose their href (entity/whitespace/case obfuscation)', () => {
  const links = ['javascript:alert(1)', ' JaVaScRiPt:alert(1)', 'java\tscript:alert(1)', '&#106;avascript:alert(1)', 'jav&#x61;script:alert(1)', 'vbscript:msgbox(1)', 'data:text/html,<script>alert(1)</script>', 'data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==', '\u0000javascript:alert(1)', 'file:///etc/passwd', '//evil.example/x'];
  for (const l of links) {
    const r = clean(`<a href="${l}">t</a>`);
    assert.doesNotMatch(r.html, /href=/i, `link not neutralised: ${JSON.stringify(l)} -> ${r.html}`);
  }
  assert.match(clean('<a href="https://ok.example/p?q=1">t</a>').html, /href="https:\/\/ok\.example\/p\?q=1"[^>]*rel="noopener noreferrer nofollow"/);
  assert.match(clean('<a href="mailto:a@example.org">t</a>').html, /href="mailto:a@example\.org"/);
});
test('remote images become inert placeholders; no src remains', () => {
  const r = clean('<img src="https://tracker.example/i.png" alt="logo"><img src="http://t.example/a.gif"><img src="//cdn.example/x.png"><img srcset="https://t.example/2x.png 2x" src="https://t.example/1x.png"><div background="https://t.example/bg.png">z</div>');
  assert.doesNotMatch(r.html, /\ssrc=|srcset|background=/i, r.html);
  assert.equal(r.remoteImages.length, 4);
  assert.match(r.html, /data-blocked="remote-image"/);
  assert.match(r.html, /alt="\[remote image blocked\]"/);
});
test('tracking pixels (<=1px) are removed entirely, including 0 size and 1x1 with remote src', () => {
  const r = clean('<p>hi</p><img src="https://t.example/p.gif" width="1" height="1"><img src="https://t.example/q.gif" width=0 height=0><img src="https://t.example/r.gif" height="1">');
  assert.equal(r.removedTrackingPixels, 3);
  assert.doesNotMatch(r.html, /<img/);
});
test('cid: images map to attachment refs', () => {
  const r = clean('<img src="cid:logo@example.org" alt="x"><img src="cid:<other@example.org>">', { cidToAttachment: { 'logo@example.org': 'att_7' } });
  assert.match(r.html, /data-attachment-ref="att_7"/);
  assert.match(r.html, /data-attachment-ref="cid:other@example\.org"/);
  assert.doesNotMatch(r.html, /\ssrc=/);
  assert.deepEqual(r.cidRefs, ['logo@example.org', 'other@example.org']);
});
test('small data:image/png stays; data:image/svg+xml and data:text/html images are dropped', () => {
  const ok = clean('<img src="data:image/png;base64,iVBORw0KGgo=" width="10" height="10">');
  assert.match(ok.html, /src="data:image\/png;base64/);
  const bad = clean('<img src="data:image/svg+xml;base64,PHN2ZyBvbmxvYWQ9YWxlcnQoMSk+" width=9><img src="data:text/html,<script>1</script>" width=9>');
  assert.doesNotMatch(bad.html, /\ssrc=/);
});
test('inline style is removed (url(), expression, fixed overlay)', () => {
  const r = clean('<p style="background:url(https://t.example/x);position:fixed;top:0;width:expression(alert(1))">x</p><td background="https://t.example/b">y</td>');
  assert.doesNotMatch(r.html, /style=|url\(|expression|position/i);
});

const XSS = [
  '<svg><script>alert(1)</script></svg>', '<svg onload=alert(1)>', '<math><mtext><table><mglyph><style><!--</style><img title="--&gt;&lt;img src=1 onerror=alert(1)&gt;">',
  '<img src=x onerror=alert(1)//', '<a href="jAvAsCrIpT&colon;alert(1)">x</a>', '<iframe srcdoc="<script>alert(1)</script>"></iframe>',
  '<noscript><p title="</noscript><img src=x onerror=alert(1)>">', '<form><math><mtext></form><form><mglyph><style></math><img src onerror=alert(1)>',
  '<select><template><style></select><img src=x onerror=alert(1)>', '<xmp><script>alert(1)</script></xmp>', '<isindex action=javascript:alert(1)>',
  '<object data="javascript:alert(1)">', '<embed src="data:text/html,<script>alert(1)</script>">', '<meta http-equiv="refresh" content="0;url=javascript:alert(1)">',
  '<button formaction="javascript:alert(1)">x</button>', '<video><source onerror=alert(1)></video>', '<body background="javascript:alert(1)">',
  '<table background="javascript:alert(1)"><tr><td>x', '<a href="x" onmouseover="alert(1)" style="position:fixed;top:0;left:0;width:100%;height:100%">overlay</a>',
  '<style>@import "https://evil.example/x.css";</style>x', '<div style="behavior:url(x.htc)">x</div>', '<scr<script>ipt>alert(1)</scr</script>ipt>',
  '"><img src=x onerror=alert(1)>', '<input autofocus onfocus=alert(1)>', '<details open ontoggle=alert(1)>', '<marquee onstart=alert(1)>x</marquee>',
];
test('XSS corpus: no executable or loadable output survives', () => {
  for (const x of XSS) {
    const { html } = clean(x);
    noExec(html);
    assert.doesNotMatch(html, /\ssrc="https?:|href="javascript/i, `${x} -> ${html}`);
  }
});
test('mutation-XSS: output is a fixed point of re-sanitisation (idempotent)', () => {
  for (const x of XSS) { const a = clean(x).html; const b = clean(a).html; assert.equal(b, a, `non-idempotent for ${x}`); }
});

test('layout attributes survive (regression: a custom ALLOWED_URI_REGEXP silently strips colspan/width/align)', () => {
  const r = clean('<table width="600" align="center"><tr><td colspan="2" align="left">x</td></tr></table>');
  assert.match(r.html, /colspan="2"/); assert.match(r.html, /align="left"/);
});
