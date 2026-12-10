// node ime-test.mjs : IME composition on a Tiptap text element, driven through CDP (Input.imeSetComposition / Input.insertText), plus composition across a remote Yjs update.
import { createRequire } from 'node:module';
import { resolve, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { writeFileSync } from 'node:fs';
const here = dirname(fileURLToPath(import.meta.url));
const require = createRequire(resolve(here, '../../../../../package.json'));
const { chromium } = require('playwright');
const headed = process.argv.includes('--headed');
const defer = process.argv.includes('--defer'); // mitigation: hold remote updates while the local replica is composing
const b = await chromium.launch({ headless: !headed, args: ['--window-position=0,0'] });
const page = await (await b.newContext({ viewport: { width: 900, height: 500 } })).newPage();
page.on('pageerror', (e) => console.log('pageerror', e.message));
const cdp = await page.context().newCDPSession(page);
await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true });
const results = [];
const rec = (name, ok, detail) => { results.push({ name, ok, detail }); console.log(defer ? '[deferred]' : '[raw]', ok ? 'PASS' : 'FAIL', name, JSON.stringify(detail)); };
const load = async () => { await page.goto(pathToFileURL(resolve(here, 'out/ime.html')).href); await page.waitForFunction(() => window.__ime); if (defer) await call('setDefer', true); };
const ime = (text, s = text.length, e = text.length) => cdp.send('Input.imeSetComposition', { text, selectionStart: s, selectionEnd: e });
const commit = (text) => cdp.send('Input.insertText', { text });
function call(f, ...a) { return callImpl(f, ...a); }
const callImpl = (f, ...a) => page.evaluate(([f, a]) => { const v = window.__ime[f]; return typeof v === 'function' ? v(...a) : v; }, [f, a]);
const focusEnd = async () => { await page.evaluate(() => { window.__ime.edA.commands.focus('end'); }); await page.waitForTimeout(150); };

// T1: plain composition and commit on replica A, replica B follows
await load();
await focusEnd();
await ime('ni');
let s1 = { composing: await call('isComposing'), dom: await call('domA'), events: await call('events').then((e) => e.slice()) };
await ime('你');
await commit('你好');
await page.waitForTimeout(50);
const t1 = { textA: await call('textA'), textB: await call('textB'), composing: await call('isComposing'), events: await call('events').then((e) => e.slice()), mid: s1 };
rec('T1 composition then commit; peer converges', t1.textA === 'hello world你好' && t1.textB === t1.textA && !t1.composing && t1.mid.composing && t1.mid.dom.includes('ni'), t1);

// T2: remote edit (prefix) arrives mid-composition
await load();
await focusEnd();
await call('holdRelay', true);
await ime('ni');
await call('remoteInsertB', 1, 'REMOTE ');
const q = await call('flush'); // remote update lands on A while the composition is open
await page.waitForTimeout(50);
const mid2 = { queued: q, composing: await call('isComposing'), dom: await call('domA'), text: await call('textA') };
await ime('你好');
await commit('你好');
await call('holdRelay', false);
await page.waitForTimeout(50);
const t2 = { mid: mid2, textA: await call('textA'), textB: await call('textB'), composing: await call('isComposing'), events: await call('events').then((e) => e.slice()) };
rec('T2 remote prefix insert lands mid-composition; composition survives and text converges', mid2.composing && (defer || mid2.dom.includes('REMOTE')) && t2.textA === t2.textB && t2.textA.includes('REMOTE') && t2.textA.includes('你好') && (t2.textA.match(/你好/g) || []).length === 1 && !t2.textA.includes('ni'), t2);

// T3: remote edit at the composition point (append at the same end)
await load();
await focusEnd();
await call('holdRelay', true);
await ime('ni');
await call('remoteInsertB', 12, '!!!');
await call('flush');
await page.waitForTimeout(50);
const mid3 = { composing: await call('isComposing'), dom: await call('domA') };
await ime('你');
await commit('你');
await call('holdRelay', false);
await page.waitForTimeout(50);
const t3 = { mid: mid3, textA: await call('textA'), textB: await call('textB') };
rec('T3 remote insert at the composition point; both inserts kept, replicas equal', t3.textA === t3.textB && t3.textA.includes('!!!') && t3.textA.includes('你') && !t3.textA.includes('ni') && mid3.composing, t3);

// T4: composition in the middle of the paragraph while a remote edit lands later in the same paragraph
await load();
await page.evaluate(() => { window.__ime.edA.commands.focus(); window.__ime.edA.commands.setTextSelection(6); });
await page.waitForTimeout(150);
await call('holdRelay', true);
await ime('zhong');
await call('remoteInsertB', 12, ' END');
await call('flush');
await page.waitForTimeout(50);
const mid4 = { composing: await call('isComposing'), dom: await call('domA') };
await ime('中');
await commit('中');
await call('holdRelay', false);
await page.waitForTimeout(50);
const t4 = { mid: mid4, textA: await call('textA'), textB: await call('textB') };
rec('T4 composition mid-text, remote edit later in the same paragraph', t4.textA === t4.textB && t4.textA.includes('中') && t4.textA.includes('END') && !t4.textA.includes('zhong') && mid4.composing, t4);

// T5: cancel a composition (empty set) leaves no residue
await load();
await focusEnd();
await ime('ab');
await ime('');
await page.waitForTimeout(30);
const t5 = { textA: await call('textA'), textB: await call('textB'), composing: await call('isComposing') };
rec('T5 composition cancelled leaves text unchanged', t5.textA === 'hello world' && t5.textB === 'hello world', t5);

await b.close();
writeFileSync(resolve(here, `results/ime${headed ? '-headed' : ''}${defer ? '-deferred' : ''}.json`), JSON.stringify({ when: new Date().toISOString(), chromium: b.version?.() ?? '', results }, null, 2));
