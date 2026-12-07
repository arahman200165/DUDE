// Generates the three proof-2 fixtures deterministically into ./fixtures (git-ignored for the big ones is not needed: article is small).
import { writeFileSync, statSync } from 'node:fs';
let seed = 42;
const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32);
const words = 'the quick brown fox jumps over lazy dog while distributed systems replicate state across unreliable networks and engineers argue about consistency latency cost throughput durable queue index cache search browser reader article markdown capture inbox note vault'.split(' ');
const sentence = () => { const n = 8 + Math.floor(rnd() * 14); const w = Array.from({ length: n }, () => words[Math.floor(rnd() * words.length)]); w[0] = w[0][0].toUpperCase() + w[0].slice(1); return w.join(' ') + '.'; };
const para = () => Array.from({ length: 3 + Math.floor(rnd() * 4) }, sentence).join(' ');

// (a) realistic ~100 KB article page with chrome, nav, ads, comments, scripts, styles, tracking pixels, hostile bits
let body = '';
for (let s = 0; s < 20; s++) {
  body += `<h2 id="s${s}">${sentence()}</h2>\n`;
  for (let p = 0; p < 6; p++) {
    let t = para();
    if (p === 1) t = t.replace('the', '<strong>the</strong>').replace('fox', '<em>fox</em>');
    if (p === 2) t += ` See <a href="/related/${s}">related reading</a> and <a href="https://example.org/ref/${s}?utm_source=x">a reference</a>.`;
    body += `<p>${t}</p>\n`;
  }
  if (s % 3 === 0) body += `<figure><img src="/img/f${s}.jpg" alt="Figure ${s}" width="640" height="360"><figcaption>${sentence()}</figcaption></figure>\n`;
  if (s % 4 === 1) body += `<blockquote><p>${para()}</p></blockquote>\n`;
  if (s % 5 === 2) body += `<ul>${Array.from({ length: 5 }, () => `<li>${sentence()}</li>`).join('')}</ul>\n<ol>${Array.from({ length: 4 }, () => `<li>${sentence()}</li>`).join('')}</ol>\n`;
  if (s === 6) body += `<pre><code class="language-ts">${'const x: number = 1;\nfunction add(a: number, b: number) { return a + b; }\n'.repeat(6)}</code></pre>\n<table><thead><tr><th>Name</th><th>Value</th></tr></thead><tbody>${Array.from({ length: 8 }, (_, i) => `<tr><td>row ${i}</td><td>${i * 7}</td></tr>`).join('')}</tbody></table>\n`;
}
const comments = Array.from({ length: 40 }, (_, i) => `<li class="comment"><span class="author">user${i}</span> <p>${sentence()}</p></li>`).join('\n');
const nav = Array.from({ length: 40 }, (_, i) => `<li><a href="/section/${i}">Section ${i}</a></li>`).join('');
const article = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Eventually consistent notes: a long read - Example Journal</title>
<meta property="og:title" content="Eventually consistent notes"><meta property="og:description" content="A long read about replication."><meta property="og:image" content="https://example.com/og.jpg">
<meta name="twitter:card" content="summary_large_image"><link rel="icon" href="/favicon.ico"><link rel="canonical" href="https://example.com/articles/eventually-consistent-notes">
<style>body{font:16px/1.5 sans-serif}.ad{display:block}${'.c' + 'x'.repeat(10) + '{color:#333}'.repeat(200)}</style>
<script>window.dataLayer=[];function track(){/* ${'tracking '.repeat(400)} */}</script>
<script type="application/ld+json">{"@context":"https://schema.org","@type":"Article","headline":"Eventually consistent notes","author":{"@type":"Person","name":"A. Writer"},"datePublished":"2026-11-02"}</script></head>
<body class="article"><header class="site-header"><a class="logo" href="/">Example Journal</a><nav><ul class="menu">${nav}</ul></nav><form action="/search"><input name="q"><button>Search</button></form></header>
<div class="ad banner"><iframe src="https://ads.example.net/slot1" width="728" height="90"></iframe><script>track('ad1')</script></div>
<main><article class="post"><h1>Eventually consistent notes</h1><p class="byline">By <span class="author">A. Writer</span> on <time datetime="2026-11-02">2 November 2026</time></p>
${body}
<p onclick="alert('xss1')">Paragraph with handler <a href="javascript:alert('xss2')">js link</a> <img src="x" onerror="alert('xss3')"></p>
</article>
<aside class="related"><h3>Related</h3><ul>${nav}</ul></aside>
<section id="comments" class="comments"><h3>Comments (40)</h3><ol>${comments}</ol><form action="/comment" method="post"><textarea name="c"></textarea><input type="submit"></form></section></main>
<footer class="site-footer"><p>${para()}</p><ul>${nav}</ul></footer><img src="https://tracker.example.net/p.gif" width="1" height="1">
<script src="https://cdn.example.net/analytics.js"></script></body></html>`;
writeFileSync('fixtures/article.html', article);

// (b) 5 MiB pathological: 200k elements, deeply nested divs + wide flat siblings
const target = 5 * 1024 * 1024;
let deep = '';
const depth = 12000; // nesting depth (HTML parsers cap/flatten around here; deep trees blow recursive algorithms)
deep += '<div>'.repeat(depth) + 'deep text' + '</div>'.repeat(depth);
let wide = '';
let count = depth * 2;
while (count < 200000) { wide += '<div class="x"><span>a</span></div>'; count += 2; }
let pad = '';
const head = '<!doctype html><html><head><title>pathological</title></head><body><article>';
const tail = '</article></body></html>';
let html = head + deep + wide;
while (html.length + tail.length < target) { html += `<p>${sentence()}</p>`; }
html = html.slice(0, target - tail.length) + tail; // may cut mid-tag; HTML parsers must cope
writeFileSync('fixtures/pathological.html', html);

// (c) hostile: billion-laughs DOCTYPE, 4 MiB attribute, 100k attributes, 1M entity references, 20k unclosed tags
const lol = ['<!DOCTYPE lolz [<!ENTITY lol "lol">', ...Array.from({ length: 9 }, (_, i) => `<!ENTITY lol${i + 1} "${`&lol${i || ''};`.repeat(10)}">`), ']>'].join('');
const attrs = Array.from({ length: 100000 }, (_, i) => `a${i}="v"`).join(' ');
const hostile = `${lol}<html><head><title>hostile</title></head><body><article><p>&lol9; &lol;</p>
<div data-big="${'A'.repeat(2 * 1024 * 1024)}">big attribute</div>
<div ${attrs}>many attributes</div>
<p>${'&lt;&amp;&#x41;&#65;&nbsp;'.repeat(40000)}</p>
${'<b><i><u><font><a href="x">'.repeat(8000)}
<p>${para()}</p></article></body></html>`;
writeFileSync('fixtures/hostile.html', hostile);
console.log(Object.fromEntries(['article', 'pathological', 'hostile'].map((n) => [n, statSync(`fixtures/${n}.html`).size])));
