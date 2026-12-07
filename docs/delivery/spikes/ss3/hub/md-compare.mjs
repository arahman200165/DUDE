import { loadEngine, PURIFY_CONFIG, toMarkdown } from './pipeline.mjs';
import TurndownService from 'turndown';
const lib = await loadEngine('jsdom');
const html = '<h2>Title <em>it</em></h2><p>Para with <strong>bold</strong>, <code>code</code>, <a href="https://a.example/x?y=1&z=2">link</a> and <img src="https://a.example/i.png" alt="pic">.<br>Next line</p><ul><li>one<ul><li>nested</li></ul></li><li>two</li></ul><ol><li>first</li><li>second</li></ol><blockquote><p>quote</p></blockquote><pre><code class="language-js">const a = 1;\nconsole.log(a);</code></pre><table><thead><tr><th>A</th><th>B</th></tr></thead><tbody><tr><td>1</td><td>x|y</td></tr></tbody></table><hr><p>*stars* and _under_ and [brackets] <b>5 &lt; 6</b></p>';
const el = lib.purify.sanitize(html, { ...PURIFY_CONFIG, RETURN_DOM: true });
console.log('--- hand-written\n' + toMarkdown(el));
console.log('--- turndown\n' + new TurndownService({ headingStyle: 'atx', codeBlockStyle: 'fenced', bulletListMarker: '-' }).turndown(el));
