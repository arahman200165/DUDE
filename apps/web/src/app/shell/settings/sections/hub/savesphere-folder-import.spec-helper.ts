import { TestBed } from '@angular/core/testing';
import type { DesktopFolderImportPreview } from '@dude-devtools/contracts/shared/models/platform-bridge.model';
import { vi } from 'vitest';
import { PLATFORM_BRIDGE } from '../../../../core/platform/platform-bridge.adapter';

export const folderPreview = (over: Partial<DesktopFolderImportPreview> = {}): DesktopFolderImportPreview => ({
  token: 'tok-1', expiresAt: '2099-01-01T00:00:00Z', folderName: 'Vault <1>', files: 5, bytes: 2048, noteFiles: 4, skippedTooLarge: 0, skippedOther: 1, truncated: false, samples: ['a.md', 'b/c.md'], consequence: 'remote-write', ...over,
});

/** A desktop bridge with `fs.pickDirectory` and `saveSphereImport`, vi.fn with plausible defaults; `extra` overrides. A `null` bridge models a build without the desktop bridge. */
export function provideFolderBridge(extra: { pick?: unknown; preview?: unknown; start?: unknown } = {}, present = true) {
  const bridge = {
    fs: { pickDirectory: vi.fn(extra.pick as never ?? (async () => ({ canceled: false, rootPath: 'C:\\notes\\vault', rootName: 'vault' }))) },
    saveSphereImport: {
      previewFolder: vi.fn(extra.preview as never ?? (async () => ({ ok: true, result: folderPreview() }))),
      startFolder: vi.fn(extra.start as never ?? (async () => ({ ok: true, result: { runId: 'run_1', sourceKind: 'folder-markdown', state: 'staged', files: 5, bytes: 2048, skipped: 1 } }))),
    },
  };
  TestBed.configureTestingModule({ providers: [{ provide: PLATFORM_BRIDGE, useValue: { get: () => (present ? bridge : undefined) } }] });
  return bridge;
}
