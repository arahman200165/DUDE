import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const uploaded = vi.hoisted(() => ({ calls: [] as { sourceSize: number; first: Uint8Array | null; options: Record<string, unknown> }[] }));
vi.mock('@dude-devtools/api-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@dude-devtools/api-client')>()),
  uploadFileResumable: vi.fn(async (_client: unknown, source: { size: number; read(o: number, l: number): Promise<Uint8Array> }, options: Record<string, unknown>) => {
    uploaded.calls.push({ sourceSize: source.size, first: await source.read(0, Math.min(4, source.size)), options });
    return { uploadId: 'up_1', sha256: 'a'.repeat(64), size: source.size };
  }),
}));

import { StageImportError, checkStageParams, stageImportFile } from './stage-import-file';

const dir = mkdtempSync(join(tmpdir(), 'dude-stage-import-'));
const archive = join(dir, 'a.zip');
writeFileSync(archive, Buffer.from('PK\u0003\u0004data'));

const api = () => ({ saveSphereImportStage: vi.fn(async (_token: string, body: { uploadId: string; sourceKind: string; fileName?: string }) => ({ id: 'run_1', sourceKind: body.sourceKind, state: 'staged' })) });

beforeEach(() => { uploaded.calls.length = 0; });

describe('checkStageParams', () => {
  it.each([
    [{ path: 'relative.zip', fileName: 'a.zip', sourceKind: 'folder-markdown' }],
    [{ path: join(dir, 'a.txt'), fileName: 'a.zip', sourceKind: 'folder-markdown' }],
    [{ path: archive, fileName: '', sourceKind: 'folder-markdown' }],
    [{ path: archive, fileName: 'x'.repeat(256), sourceKind: 'folder-markdown' }],
    [{ path: archive, fileName: 'a.zip', sourceKind: 'Folder Markdown!' }],
  ])('refuses %j with a closed code', (params) => {
    expect(() => checkStageParams(params)).toThrowError(StageImportError);
    try { checkStageParams(params); } catch (error) { expect((error as StageImportError).code).toBe('invalid-params'); }
  });
});

describe('stageImportFile', () => {
  it('uploads the file with the owner token and stages one run for that upload', async () => {
    const client = api();
    const run = await stageImportFile(client as never, 'dob_token', { path: archive, fileName: 'notes.zip', sourceKind: 'folder-markdown' });
    expect(run).toMatchObject({ id: 'run_1', state: 'staged' });
    expect(uploaded.calls).toHaveLength(1);
    expect(uploaded.calls[0]!.options).toMatchObject({ auth: 'dob_token', mime: 'application/zip' });
    expect(Buffer.from(uploaded.calls[0]!.first!).toString('latin1')).toBe('PK\u0003\u0004');
    expect(client.saveSphereImportStage).toHaveBeenCalledWith('dob_token', { uploadId: 'up_1', sourceKind: 'folder-markdown', fileName: 'notes.zip' });
  });

  it('answers file-unreadable for a missing or empty archive, without a path in the message, and uploads nothing', async () => {
    const empty = join(dir, 'empty.zip');
    writeFileSync(empty, '');
    for (const path of [join(dir, 'missing.zip'), empty]) {
      const error = await stageImportFile(api() as never, 't', { path, fileName: 'x.zip', sourceKind: 'folder-markdown' }).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(StageImportError);
      expect((error as StageImportError).code).toBe('file-unreadable');
      expect((error as StageImportError).message).not.toContain(dir);
    }
    expect(uploaded.calls).toHaveLength(0);
  });
});
