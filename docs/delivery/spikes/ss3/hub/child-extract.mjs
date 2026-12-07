import { readFileSync } from 'node:fs';
import { extract } from './pipeline.mjs';
const [engine, fixture] = process.argv.slice(2);
const r = await extract(engine, readFileSync(`fixtures/${fixture}.html`, 'utf8'), 'https://example.com/a', {});
console.log(JSON.stringify({ ok: true, T: r.T, mdLen: r.markdown?.length }));
