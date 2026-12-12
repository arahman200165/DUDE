import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * Track B suite: the Hub code of the annotated-copy export and of annotation indexing can reach the blob store only the way the design says (32-SS4, Milestone 982, PD-227): the export service READS the original
 * (`blobs.open`) and PUTS exactly one new blob (the result); the engine, the plan, the worker and the indexer never touch the blob store or the file system's writers at all; nothing here deletes a blob (garbage
 * collection is `blob-gc.ts` only). The runtime proof (the original's hash before and after every path) is `server/savesphere-pdf-originals-untouched.spec.ts`.
 */
const here = dirname(fileURLToPath(import.meta.url));
const strip = (code: string): string => code.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
const read = (...parts: string[]): string => strip(readFileSync(join(here, ...parts), 'utf8'));

describe('Hub PDF export and annotation code never writes to or deletes the original', () => {
  it.each(['export-engine.ts', 'export-plan.ts', 'export-types.ts', '../docs/annotation-passages.ts'])('%s has no blob store access and no file writer', (name) => {
    const code = read(name);
    expect(/\bblobs?\b\s*\./.test(code) || /BlobStore/.test(code), `${name} touches the blob store`).toBe(false);
    expect(/\b(?:writeFile\w*|appendFile\w*|createWriteStream|unlink\w*|rm\w*Sync|rename\w*|copyFile\w*|truncate\w*)\b/.test(code), `${name} writes files`).toBe(false);
  });

  it('the service reads the original with open() and stores the result with exactly one put(), of the output bytes, and never deletes a blob', () => {
    const code = read('export-service.ts');
    expect((code.match(/\.put\(/g) ?? []).length).toBe(1);
    expect(code).toMatch(/blobs\.put\(outcome\.bytes\b/);
    expect(code).toMatch(/blobs\.open\(sourceSha/);
    expect(/\.delete\(|\.unlink|\.rm\(|gc\b/i.test(code.replace(/pending\.delete|map\.delete/g, '')), 'the service deletes a blob').toBe(false);
    expect(/UPDATE\s+attachments|DELETE\s+FROM\s+(?:attachments|blobs)|UPDATE\s+blobs/i.test(code), 'the service edits an attachment or blob row').toBe(false);
  });

  it('the worker child writes one file, the OUTPUT path of its request, never the input it was given (the work-dir copy of the original) and never anything else', () => {
    const code = read('export-worker.ts');
    expect(code.match(/\bwriteFile\(([^,]+),/g)).toEqual(['writeFile(request.outputPath,']);
    expect(/\b(?:appendFile|createWriteStream|unlink|rm|rename|copyFile|truncate)\b/.test(code)).toBe(false);
    expect(/writeFile\([^)]*inputPath/.test(code)).toBe(false);
  });

  it('the runner copies the original OUT to a work file and cleans only its own work directory: no blob store call at all', () => {
    const code = read('export-runner.ts').replace(/^import .*$/gm, '');
    expect(/\bblobs?\b/.test(code)).toBe(false);
    const removals = code.match(/\brm\(([^,)]+)/g) ?? [];
    expect(removals).toEqual(['rm(dir']);
  });
});
