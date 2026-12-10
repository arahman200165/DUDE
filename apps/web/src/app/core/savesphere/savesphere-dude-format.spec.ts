import { describe, expect, it } from 'vitest';
import { SAVESPHERE_EXPORT_PASSPHRASE_MIN, SAVESPHERE_IMPORT_REFUSALS, saveSphereExportDownloadPath } from '@dude-devtools/contracts/hub';
import {
  EXPORT_ERROR_WORDS, IMPORT_REFUSAL_REASON_WORDS, checkDudeImportChoice, checkExportPassphrase, dudeImportFailureWords, importRefusalWords, refusalReasonOf, sortByNewest, toDudeImportPreviewView,
  toExportJobView, toExportPreviewView, toImportJobView,
} from './savesphere-dude-format';
import { dudeImportJob, dudeImportPreview, exportJob, exportPreview } from './savesphere-import.spec-helper';

describe('export preview', () => {
  it('lists counts and sizes, and says nothing is written yet', () => {
    const view = toExportPreviewView(exportPreview());
    expect(view.counts.find((r) => r.key === 'items')!.value).toBe(10);
    expect(view.size).toContain('48.8 KiB');
    expect(view.originals).toBe('2 original files, 2.0 KiB.');
    expect(view.blocked).toBeNull();
    expect(view.vaultChoice).toBe('available');
  });
  it('words the vault states: empty, locked and available', () => {
    expect(toExportPreviewView(exportPreview({ vault: { state: 'unlocked', items: 0, trashed: 0, unlocked: true, included: 0 } })).vaultChoice).toBe('none');
    const locked = toExportPreviewView(exportPreview({ vault: { state: 'locked', items: 3, trashed: 0, unlocked: false, included: 0 } }));
    expect(locked.vaultChoice).toBe('locked');
    expect(locked.vaultLine).toContain('locked');
  });
  it('blocks while an export runs or the retained limit is reached', () => {
    expect(toExportPreviewView(exportPreview({ running: true })).blocked).toContain('already running');
    expect(toExportPreviewView(exportPreview({ retained: 5, retainLimit: 5 })).blocked).toContain('Delete one');
  });
});

describe('export passphrase', () => {
  it('needs 12 to 256 characters typed twice', () => {
    expect(checkExportPassphrase('short', 'short').ok).toBe(false);
    expect(checkExportPassphrase('x'.repeat(SAVESPHERE_EXPORT_PASSPHRASE_MIN), 'y'.repeat(SAVESPHERE_EXPORT_PASSPHRASE_MIN)).message).toContain('not the same');
    expect(checkExportPassphrase('x'.repeat(300), 'x'.repeat(300)).ok).toBe(false);
    expect(checkExportPassphrase('correct horse battery', 'correct horse battery')).toEqual({ ok: true, message: '' });
  });
});

describe('export jobs', () => {
  it('links the finished package to the download route and keeps no link while building or after failing', () => {
    const done = toExportJobView(exportJob());
    expect(done.downloadHref).toBe(saveSphereExportDownloadPath('exp_1'));
    expect(done).toMatchObject({ state: { label: 'Ready to download', tone: 'ok' }, size: '120.6 KiB', canDelete: true, busy: false });
    const running = toExportJobView(exportJob({ status: 'running', finishedAt: null, sha256: null, fileName: null }));
    expect(running).toMatchObject({ downloadHref: null, busy: true, canDelete: false, size: '' });
    const failed = toExportJobView(exportJob({ status: 'failed', error: 'vault-locked' }));
    expect(failed.error).toBe(EXPORT_ERROR_WORDS['vault-locked']);
    expect(toExportJobView(exportJob({ status: 'failed', error: 'mystery' })).error).toBe(EXPORT_ERROR_WORDS['failed']);
    expect(toExportJobView(exportJob({ includesVault: true, vaultItems: 2 })).summary).toContain('2 vault items');
  });
  it('sorts newest first', () => {
    expect(sortByNewest([{ createdAt: 'a' }, { createdAt: 'c' }, { createdAt: 'b' }]).map((j) => j.createdAt)).toEqual(['c', 'b', 'a']);
  });
});

describe('import refusals', () => {
  it('words every closed refusal of the Hub', () => {
    for (const reason of SAVESPHERE_IMPORT_REFUSALS) expect(IMPORT_REFUSAL_REASON_WORDS[reason], reason).toBeTruthy();
  });
  it('reads only the closed reason in parentheses and never shows the Hub message', () => {
    expect(refusalReasonOf('The package is damaged (manifest-tampered)')).toBe('manifest-tampered');
    expect(refusalReasonOf('Something (not-a-real-reason)')).toBeNull();
    expect(refusalReasonOf('no parentheses')).toBeNull();
    const words = dudeImportFailureWords('bad-request', 'Evil <script> text from the package (part-damaged)');
    expect(words).toBe(importRefusalWords('part-damaged'));
    expect(words).not.toContain('Evil');
    expect(dudeImportFailureWords('step-up-required', 'x')).toContain('password');
    expect(dudeImportFailureWords('mystery', 'x')).toBe('The import could not be started.');
    expect(importRefusalWords(undefined)).toBe('The import failed.');
  });
});

describe('DUDE-DevTools package import', () => {
  it('previews counts, library state and the allowed modes, defaulting to an empty library', () => {
    const view = toDudeImportPreviewView(dudeImportPreview());
    expect(view.defaultMode).toBe('into-empty');
    expect(view.library).toBe('This library is empty.');
    expect(view.conflicts).toBeNull();
    expect(view.vault).toBe('none');
  });
  it('falls back to copies when the library is not empty, and reports conflicts', () => {
    const view = toDudeImportPreviewView(dudeImportPreview({ library: { empty: false, items: 4, collections: 1, tags: 2 }, modes: { intoEmpty: false, mergeAsCopies: true }, conflicts: { items: 2, collections: 0, attachments: 1, links: 0 } }));
    expect(view.defaultMode).toBe('merge-as-copies');
    expect(view.modes[0]!.allowed).toBe(false);
    expect(view.conflicts).toContain('3 identifiers');
    expect(toDudeImportPreviewView(dudeImportPreview({ modes: { intoEmpty: false, mergeAsCopies: false } })).defaultMode).toBeNull();
  });
  it('checks the choice before Start is offered', () => {
    const view = toDudeImportPreviewView(dudeImportPreview({ vault: { present: true, items: 2, passphraseRequired: true } }));
    expect(checkDudeImportChoice(null, { mode: 'into-empty', vault: 'skip', passphrase: '' }).ok).toBe(false);
    expect(checkDudeImportChoice(view, { mode: null, vault: 'skip', passphrase: '' }).ok).toBe(false);
    expect(checkDudeImportChoice(view, { mode: 'into-empty', vault: 'include', passphrase: '' }).message).toContain('passphrase');
    expect(checkDudeImportChoice(view, { mode: 'into-empty', vault: 'include', passphrase: 'x' }).ok).toBe(true);
    expect(checkDudeImportChoice(view, { mode: 'merge-as-copies', vault: 'skip', passphrase: '' }).ok).toBe(true);
    expect(checkDudeImportChoice(toDudeImportPreviewView(dudeImportPreview({ running: true })), { mode: 'into-empty', vault: 'skip', passphrase: '' }).message).toContain('already running');
    const blocked = toDudeImportPreviewView(dudeImportPreview({ library: { empty: false, items: 1, collections: 0, tags: 0 }, modes: { intoEmpty: false, mergeAsCopies: true } }));
    expect(checkDudeImportChoice(blocked, { mode: 'into-empty', vault: 'skip', passphrase: '' }).ok).toBe(false);
  });
  it('words jobs and their failures', () => {
    expect(toImportJobView(dudeImportJob())).toMatchObject({ busy: true, mode: 'Into an empty library', state: { label: 'Importing' } });
    expect(toImportJobView(dudeImportJob({ status: 'failed', error: 'vault-passphrase-wrong', mode: 'merge-as-copies' }))).toMatchObject({ error: importRefusalWords('vault-passphrase-wrong'), mode: 'As copies' });
  });
});
