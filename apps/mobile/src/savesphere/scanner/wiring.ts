import { notifyCaptureQueueChanged, requestCaptureUpload } from '../capture/capture-runtime';
import { getCaptureQueueStore } from '../capture/queue';
import { createNoteAttachDeps } from '../note-attach/port';
import type { SaveSphereRuntime } from '../runtime';
import { drainPendingScanPages, saveScanAsPdfItem, addScanToNote, sweepScans, type DestinationOutcome, type NewPdfDeps, type NotePagesDeps } from './destinations';
import type { ScanAnswer } from './model';
import { expoScanFs } from './pending-fs';
import { scannerNative } from './scanner-native';

/**
 * The production wiring of the scanner's destinations (32-SS4, Milestone 981): the 32-SS3 capture queue and its upload job for a new PDF item, and the Milestone 972 attach path for pages in a note.
 * Everything here is a thin binding; the rules are in `destinations.ts` and `model.ts`, which node specs pin over fakes.
 */
const fs = expoScanFs();

export function newPdfDeps(runtime: SaveSphereRuntime | null): NewPdfDeps {
  return {
    createCapture: draft => getCaptureQueueStore().create(draft),
    afterQueued: () => { notifyCaptureQueueChanged(); void requestCaptureUpload(runtime).catch(() => undefined); },
    discardScan: async scanId => { await scannerNative()?.discard(scanId); },
    now: Date.now,
  };
}

export function notePagesDeps(runtime: SaveSphereRuntime, place: NotePagesDeps['place']): NotePagesDeps {
  return { fs, attach: createNoteAttachDeps(runtime), place, now: Date.now };
}

export const saveAsPdfItem = (runtime: SaveSphereRuntime | null, answer: ScanAnswer): Promise<DestinationOutcome> => saveScanAsPdfItem(newPdfDeps(runtime), answer);
export const addToNote = (runtime: SaveSphereRuntime, place: NotePagesDeps['place'], itemId: string, answer: ScanAnswer): Promise<DestinationOutcome & { readonly pending?: number }> => addScanToNote(notePagesDeps(runtime, place), itemId, answer);

/** Finishes the uploads of pages that waited for the Hub (note screen on open and after a sync), then sweeps what nothing waits for. Never throws. */
export async function resumeScanPages(runtime: SaveSphereRuntime): Promise<number> {
  try {
    const result = await drainPendingScanPages({ fs, attach: createNoteAttachDeps(runtime), now: Date.now });
    await sweepScans(fs);
    return result.uploaded;
  } catch { return 0; }
}

/** The owner closed the sheet with a scan in hand: its private copies go. */
export async function discardScan(scanId: string): Promise<void> { await scannerNative()?.discard(scanId); }
