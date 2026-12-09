import { readFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { EMAIL_WORKER_SOURCE, EMAIL_WORKER_SOURCE_SHA256 } from './email-worker-source.generated.js';

/**
 * The embedded Email Worker is a build of `workers/email-worker/src/email-worker.ts`. This is the cheap drift check (the generator's own `--check` and `npm run check:generated` are the gates): the
 * generated file must equal a fresh build, and the module must be a valid single-export ES module with no imports that a Worker runtime can load.
 */
const root = path.resolve(import.meta.dirname, '../../../../..');
interface Generator { buildEmailWorkerModule(source: string): string; generatedFileText(module: string): string }

describe('the embedded Email Worker module', () => {
  it('equals a fresh build of the Worker source (run `npm run generate:registry` after changing it)', async () => {
    const generator = await import(pathToFileURL(path.join(root, 'scripts/generate-email-worker.mjs')).href) as Generator;
    const fresh = generator.buildEmailWorkerModule(readFileSync(path.join(root, 'workers/email-worker/src/email-worker.ts'), 'utf8'));
    expect(EMAIL_WORKER_SOURCE).toBe(fresh);
    expect(readFileSync(path.join(root, 'apps/hub/src/savesphere/mail/email-worker-source.generated.ts'), 'utf8').replace(/\r\n/g, '\n')).toBe(generator.generatedFileText(fresh));
    expect(EMAIL_WORKER_SOURCE_SHA256).toMatch(/^[0-9a-f]{64}$/);
  });

  it('is plain JavaScript with exactly one export, the default handler, and no import', async () => {
    expect(EMAIL_WORKER_SOURCE.match(/^export\b.*$/gm)).toEqual(['export default {']);
    expect(EMAIL_WORKER_SOURCE).not.toMatch(/^\s*import\b/m);
    expect(EMAIL_WORKER_SOURCE).not.toMatch(/:\s*(?:string|number|boolean|Uint8Array)\b/);
    const loaded = await import(`data:text/javascript,${encodeURIComponent(EMAIL_WORKER_SOURCE)}`) as { default: { email: unknown }; [key: string]: unknown };
    expect(Object.keys(loaded)).toEqual(['default']);
    expect(typeof loaded.default.email).toBe('function');
  });
});
