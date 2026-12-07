import { writeFileSync, readFileSync } from 'node:fs';
const wrap = (b) => `<!doctype html><html><head><title>t</title></head><body><article><p>Intro paragraph with enough words to look like an article body, repeated for length. ${'word '.repeat(80)}</p>${b}<p>${'tail '.repeat(80)}</p></article></body></html>`;
const lol = ['<!DOCTYPE lolz [<!ENTITY lol "lol">', ...Array.from({ length: 9 }, (_, i) => `<!ENTITY lol${i + 1} "${`&lol${i || ''};`.repeat(10)}">`), ']>'].join('');
writeFileSync('fixtures/h-doctype-bomb.html', lol + wrap('<p>&lol9;</p>'));
writeFileSync('fixtures/h-big-attr.html', wrap(`<div data-big="${'A'.repeat(2 * 1024 * 1024)}">x</div>`));
writeFileSync('fixtures/h-many-attrs.html', wrap(`<div ${Array.from({ length: 100000 }, (_, i) => `a${i}="v"`).join(' ')}>x</div>`));
writeFileSync('fixtures/h-entities.html', wrap(`<p>${'&lt;&amp;&#x41;&#65;&nbsp;'.repeat(100000)}</p>`));
writeFileSync('fixtures/h-unclosed-formatting.html', wrap('<b><i><u><font><a href="x">'.repeat(8000)));
writeFileSync('fixtures/h-deep-nesting.html', wrap('<div>'.repeat(12000) + 'x' + '</div>'.repeat(12000)));
writeFileSync('fixtures/h-wide-200k.html', wrap('<div class="x"><span>a</span></div>'.repeat(100000)));
// large but realistic: the article repeated to ~5 MiB (about 60k elements)
const a = readFileSync('fixtures/article.html', 'utf8'); const m = a.match(/<article class="post">([\s\S]*)<\/article>/)[1];
writeFileSync('fixtures/large-real.html', wrap(m.repeat(Math.ceil((5 * 1024 * 1024 - 2000) / m.length))).slice(0, 5 * 1024 * 1024 - 20) + '</article></body></html>');
