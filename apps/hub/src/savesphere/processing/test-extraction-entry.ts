import { PRODUCTION_WORKER_JOB_HANDLERS } from '../../workers/worker-job-handlers.js';
import { runInternalWorkerIfRequested } from '../../workers/worker-mode.js';

// esbuild entry for the extraction runner specs (never imported by `main.ts`, so never in a release bundle): the real worker host and the REAL production handlers (so a real child runs the real
// extraction), plus three misbehaving kinds that honour the runner's file contract, to prove the kill, the heap ceiling and a crash.
const spin = async (): Promise<never> => { for (;;) { /* a CPU hang: only the wall-clock kill ends it */ } };
const blow = async (): Promise<never> => {
  const hoard: string[][] = [];
  for (;;) hoard.push(new Array<string>(1_000_000).fill('x'.repeat(64)));
};
const crash = async (): Promise<never> => process.exit(9);

void runInternalWorkerIfRequested(process.argv.slice(2), {
  jobHandlers: { ...PRODUCTION_WORKER_JOB_HANDLERS, 'test.extract-spin': spin, 'test.extract-blow': blow, 'test.extract-crash': crash },
}).then((code) => process.exit(code ?? 2));
