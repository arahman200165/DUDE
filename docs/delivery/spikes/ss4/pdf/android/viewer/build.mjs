import { build } from 'esbuild';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
const here = import.meta.dirname;
let worker = readFileSync(path.join(here, '..', '..', 'node_modules', 'pdfjs-dist', 'legacy', 'build', 'pdf.worker.min.mjs'), 'utf8');
const classic = process.env.WORKER_MODE === 'classic';
if (classic) worker = worker.replaceAll('import.meta.url', 'self.location.href').replace(/export\s*\{\s*WorkerMessageHandler\s*\};?\s*$/, '');
const res = await build({ entryPoints: [path.join(here, 'viewer-entry.js')], bundle: true, write: false, format: 'iife', platform: 'browser', target: ['chrome100'], minify: true, legalComments: 'none', charset: 'ascii', logLevel: 'error',
  define: { __PDF_WORKER__: JSON.stringify(worker), __WORKER_MODULE__: JSON.stringify(!classic), 'process.env.NODE_ENV': '"production"' } });
const js = res.outputFiles[0].text.replaceAll('</script', '<\\/script').replaceAll('<!--', '<\\!--');
const hash = createHash('sha256').update(js).digest('base64');
const connect = process.env.CONNECT_SRC || "'none'";
// SAME lockdown as the editor (default-src 'none', hashed script, connect-src 'none') plus ONE addition: worker-src blob: for the pdf.js worker.
const csp = `default-src 'none'; script-src 'sha256-${hash}'; worker-src blob:; style-src 'unsafe-inline'; font-src data:; img-src data: blob:; connect-src ${connect}; form-action 'none'; base-uri 'none'`;
const css = `html,body{margin:0;height:100%;background:#444;overflow:hidden}#scroller{position:absolute;inset:0;overflow:auto;-webkit-overflow-scrolling:touch}#pages{display:flex;flex-direction:column;align-items:center;gap:8px;padding:8px 0}
.page{position:relative;background:#fff;flex:none;--scale-round-x:1px;--scale-round-y:1px}.page canvas{position:absolute;left:0;top:0}
.textLayer{color-scheme:only light;position:absolute;text-align:initial;inset:0;overflow:clip;opacity:1;line-height:1;letter-spacing:normal;word-spacing:normal;-webkit-text-size-adjust:none;text-size-adjust:none;forced-color-adjust:none;transform-origin:0 0;caret-color:CanvasText;z-index:0;--min-font-size:1;--text-scale-factor:calc(var(--total-scale-factor)*var(--min-font-size));--min-font-size-inv:calc(1/var(--min-font-size))}
.textLayer :is(span,br){color:transparent;position:absolute;white-space:pre;cursor:text;transform-origin:0% 0%;-webkit-user-select:text;user-select:text}
.textLayer>:not(.markedContent),.textLayer .markedContent span:not(.markedContent){z-index:1;--font-height:0;font-size:calc(var(--text-scale-factor)*var(--font-height));--scale-x:1;--rotate:0deg;transform:rotate(var(--rotate)) scaleX(var(--scale-x)) scale(var(--min-font-size-inv))}
.textLayer .markedContent{display:contents}
.textLayer ::selection{background:rgba(0,0,255,.25)}`;
const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta http-equiv="Content-Security-Policy" content="${csp}"><title>SaveSphere PDF spike</title><style>${css}</style></head><body><div id="scroller"><div id="pages"></div></div><script>${js}</script></body></html>\n`;
const out = process.env.OUT || path.join(here, 'out', 'index.html');
mkdirSync(path.dirname(out), { recursive: true }); writeFileSync(out, html);
console.log('viewer html', (html.length / 1048576).toFixed(2), 'MiB; js', (js.length / 1048576).toFixed(2), 'MiB; worker', (worker.length / 1048576).toFixed(2), 'MiB');
