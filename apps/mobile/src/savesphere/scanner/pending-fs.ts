import { PENDING_FILE, isScanId, type ScanFs } from './pending';
import { SCAN_DIRECTORY } from './model';
import { readFileHead } from '../note-attach/pickers';
import { sha256OfSmallFile } from '../../hub/native';

/**
 * The `expo-file-system` adapter of the scan directories (32-SS4, Milestone 981): `<document>/savesphere-scan/<scanId>/`, the folder `dude-devtools-scanner` writes into. Lazy import, so nothing
 * native loads in a node run. Only valid scan IDs and the fixed manifest file name are ever built into a path.
 */
export function expoScanFs(): ScanFs {
  type System = typeof import('expo-file-system');
  let loaded: Promise<{ system: System; root: InstanceType<System['Directory']> }> | null = null;
  const open = (): Promise<{ system: System; root: InstanceType<System['Directory']> }> => {
    loaded ??= import('expo-file-system').then(system => ({ system, root: new system.Directory(system.Paths.document, SCAN_DIRECTORY) }));
    return loaded;
  };
  const checkedId = (scanId: string): string => { if (!isScanId(scanId)) throw new Error('Not a scan.'); return scanId; };
  const checkedFile = (file: string): string => { if (!/^(?:page-\d{3}\.jpg|scan\.pdf|pending\.json(?:\.tmp)?)$/.test(file)) throw new Error('Not a scan file.'); return file; };
  const directory = async (scanId: string) => { const { system, root } = await open(); return new system.Directory(root, checkedId(scanId)); };
  const file = async (scanId: string, name: string) => { const { system, root } = await open(); return new system.File(root, checkedId(scanId), checkedFile(name)); };
  return {
    async list() {
      const { root } = await open();
      if (!root.exists) return [];
      return root.list().map(entry => entry.name).filter(isScanId);
    },
    async readManifest(scanId) {
      const manifest = await file(scanId, PENDING_FILE);
      return manifest.exists ? manifest.textSync() : null;
    },
    async writeManifest(scanId, text) {
      const temp = await file(scanId, `${PENDING_FILE}.tmp`);
      if (!temp.exists) temp.create({ intermediates: true });
      temp.write(text);
      await temp.move(await file(scanId, PENDING_FILE), { overwrite: true });
    },
    async removeScan(scanId) {
      const dir = await directory(scanId);
      if (dir.exists) dir.delete();
    },
    async removeFile(scanId, name) {
      const target = await file(scanId, name);
      if (target.exists) target.delete();
    },
    async ageMs(scanId) {
      const dir = await directory(scanId);
      if (!dir.exists) return null;
      const modified = dir.info().modificationTime;
      return typeof modified === 'number' ? Math.max(0, Date.now() - modified) : 0;
    },
    async uriOf(scanId, name) { return (await file(scanId, name)).uri; },
    async size(uri) {
      const { system } = await open();
      const target = new system.File(uri);
      return target.exists ? target.size : null;
    },
    head: (uri, length) => readFileHead(uri, length),
    sha256: (uri, size) => sha256OfSmallFile(uri, size),
  };
}
