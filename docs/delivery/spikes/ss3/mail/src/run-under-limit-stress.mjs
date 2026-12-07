// Worst inputs that stay just UNDER postal-mime's default limits (so the limits do not save us): measure time.
import { parseInWorker } from './parse-in-worker.mjs';
import { bombHeaders, bombWideParts, bombNestedMultiparts, bombRfc822Chain } from './gen-fixtures.mjs';
const cases = {
  'headers 30000 (just under 2 MiB@64B)': bombHeaders(30000),
  'wide 9990 parts': bombWideParts(9990),
  'nested 250 multiparts': bombNestedMultiparts(250),
  'rfc822 chain 10 deep (inline limit)': bombRfc822Chain(10),
  'rfc822 chain 400 deep': bombRfc822Chain(400),
};
for (const [n, v] of Object.entries(cases)) {
  const r = await parseInWorker(Buffer.from(v, 'latin1'), { timeoutMs: 10_000 });
  console.log(n.padEnd(40), r.status.padEnd(12), 'wall', r.wallMs, 'ms', 'parse', r.parseMs ?? '-', 'rssΔ', r.rssPeakDeltaMb, 'MB', r.code ?? '');
}
