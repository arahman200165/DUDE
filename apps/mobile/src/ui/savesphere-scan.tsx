import { useCallback, useReducer, useRef } from 'react';
import { Modal, View } from 'react-native';
import { addToNote, discardScan, saveAsPdfItem } from '../savesphere/scanner/wiring';
import { CLOSED, SCAN_DISCLOSURE, SCAN_FIRST_USE_HINT, planScanSheet, reduceSheet, type ScanDestinationId, type ScanOrigin } from '../savesphere/scanner/model';
import { scannerNative } from '../savesphere/scanner/scanner-native';
import { useScanAvailability } from '../savesphere/scanner/use-scan-availability';
import { useSaveSphere } from '../savesphere/use-savesphere';
import { useWorkbench } from '../state/workbench-provider';
import { Button, Label, Section } from './primitives';

/**
 * Scan a document (32-SS4, Milestone 981, PD-228): a button and the destination sheet. The button exists only where the scanner is available (Google Play services present; otherwise it is hidden
 * and Settings > SaveSphere says why). The sheet has two steps in one place: the first-use hint and Scan, then the two destinations with a page-count preview. Every rule (what is offered, what a
 * failure says, what is kept) is in `savesphere/scanner/`; this file renders `reduceSheet` and calls the destinations.
 *
 * `origin` `{kind: 'note'}` also offers "Add to this note" and needs `place` (the editor's `insertImage` for each page); `{kind: 'capture'}` offers the new PDF item only.
 */
export interface SaveSphereScanProps {
  readonly origin: ScanOrigin;
  /** Places one `image` node per page at the open note's caret; false when the note is not open for editing. Only for a note. */
  readonly place?: (pages: readonly { readonly sha256: string; readonly alt: string }[]) => boolean;
  /** A scan was saved (the screen may refresh its list or sync). */
  readonly onSaved?: () => void;
}

export function SaveSphereScan({ origin, place, onSaved }: SaveSphereScanProps) {
  const { theme } = useWorkbench();
  const { runtime } = useSaveSphere();
  const { showButtons } = useScanAvailability();
  const [sheet, dispatch] = useReducer(reduceSheet, CLOSED);
  const keptScan = useRef<string | null>(null);

  const close = useCallback(() => {
    // The owner's own choice to drop a completed scan: its private copies go with the sheet.
    const scanId = keptScan.current;
    keptScan.current = null;
    if (scanId !== null) void discardScan(scanId);
    dispatch({ type: 'close' });
  }, []);

  const scan = useCallback(async () => {
    const native = scannerNative();
    if (native === null) return;
    dispatch({ type: 'scan-started' });
    const answer = await native.scan();
    keptScan.current = answer.status === 'ok' ? answer.scanId : null;
    dispatch({ type: 'scan-finished', answer });
  }, []);

  const save = useCallback(async (destination: ScanDestinationId) => {
    if (sheet.step !== 'choose') return;
    const { answer } = sheet;
    dispatch({ type: 'save-started', destination });
    let outcome;
    try {
      outcome = destination === 'new-pdf' || origin.kind !== 'note' || runtime === null || place === undefined
        ? await saveAsPdfItem(runtime, answer)
        : await addToNote(runtime, place, origin.itemId, answer);
    } catch { outcome = { ok: false as const, message: 'The scan could not be saved. It is still on this phone; try again.' }; }
    if (outcome.ok) {
      // New PDF item: the queue holds the file and the scan's copies are gone. Note pages: the pages that wait stay recorded on this phone, the sheet no longer owns them.
      keptScan.current = null;
      dispatch({ type: 'saved', message: outcome.message });
      onSaved?.();
    } else dispatch({ type: 'save-failed', message: outcome.message });
  }, [sheet, origin, runtime, place, onSaved]);

  if (!showButtons) return null;
  const busy = sheet.step === 'scanning' || sheet.step === 'saving';
  const plan = sheet.step === 'choose' || sheet.step === 'saving' ? planScanSheet(origin, sheet.answer) : null;
  const gap = theme.metrics.spaceNormal;
  return <View>
    <Button testID="scan-open" title="Scan a document" hint="Opens Google's document scanner" onPress={() => dispatch({ type: 'open' })} />
    <Modal visible={sheet.step !== 'closed'} transparent animationType={theme.reducedMotion ? 'none' : 'slide'} onRequestClose={() => { if (!busy) close(); }} statusBarTranslucent navigationBarTranslucent>
      <View style={{ flex: 1, justifyContent: 'flex-end', backgroundColor: theme.colors.scrim }}>
        <View accessibilityViewIsModal accessibilityLabel="Scan a document" style={{
          gap, padding: theme.metrics.spacePanel, backgroundColor: theme.colors.panelElevated, borderTopLeftRadius: theme.metrics.radius * 2, borderTopRightRadius: theme.metrics.radius * 2, borderWidth: 1, borderColor: theme.colors.border,
        }}>
          <Label accessibilityRole="header" style={{ fontWeight: '700' }}>{sheet.step === 'done' ? 'Scan saved' : plan === null ? 'Scan a document' : 'Where should this scan go?'}</Label>
          {(sheet.step === 'ready') && <>
            <Label>{origin.kind === 'note' ? 'Scan with your camera. Afterwards you choose: a new PDF item, or the pages in this note.' : 'Scan with your camera. The scan is saved as a new PDF item.'}</Label>
            <Label muted testID="scan-first-use-hint">{SCAN_FIRST_USE_HINT}</Label>
            <Label muted>{SCAN_DISCLOSURE}</Label>
            {sheet.message !== null && <Label testID="scan-problem" accessibilityRole="alert" accessibilityLiveRegion="assertive" style={{ color: theme.status.error }}>! {sheet.message}</Label>}
            <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap }}>
              <Button testID="scan-start" title="Scan" selected onPress={() => { void scan(); }} />
              <Button testID="scan-cancel" title="Cancel" onPress={close} />
            </View>
          </>}
          {sheet.step === 'scanning' && <Label accessibilityLiveRegion="polite">Scanner open…</Label>}
          {plan !== null && <>
            <Label testID="scan-preview" accessibilityLiveRegion="polite">{plan.preview}</Label>
            {sheet.step === 'choose' && sheet.message !== null && <Label testID="scan-problem" accessibilityRole="alert" accessibilityLiveRegion="assertive" style={{ color: theme.status.error }}>! {sheet.message}</Label>}
            {plan.options.map(option => <View key={option.id} style={{ gap: theme.metrics.spaceMicro }}>
              <Button testID={`scan-destination-${option.id}`} title={sheet.step === 'saving' && sheet.destination === option.id ? `${option.label}…` : option.label} disabled={!option.enabled || busy} onPress={() => { void save(option.id); }} />
              <Label muted>{option.detail}</Label>
            </View>)}
            <Button testID="scan-discard" title="Discard scan" disabled={busy} hint="Deletes the scan from this phone" onPress={close} />
          </>}
          {sheet.step === 'done' && <>
            <Label testID="scan-done" accessibilityLiveRegion="polite">{sheet.message}</Label>
            <Button testID="scan-close" title="Done" selected onPress={close} />
          </>}
        </View>
      </View>
    </Modal>
  </View>;
}

/** The capture screen's entry (PD-228 "Where it starts"): a section that exists only where scanning does. */
export function SaveSphereScanSection() {
  const { showButtons } = useScanAvailability();
  if (!showButtons) return null;
  return <Section title="Scan a document">
    <Label muted>Scan paper with your camera. The result is saved here as a PDF and uploads with your other captures.</Label>
    <SaveSphereScan origin={{ kind: 'capture' }} />
  </Section>;
}

/** The settings line of Settings > SaveSphere: only when scanning is not available, and then why. */
export function SaveSphereScanSettingsLine() {
  const { settingsLine } = useScanAvailability();
  if (settingsLine === null) return null;
  return <Section title="Document scanning"><Label testID="scan-settings-line" muted>{settingsLine}</Label></Section>;
}
