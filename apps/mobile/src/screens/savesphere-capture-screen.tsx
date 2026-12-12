import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AccessibilityInfo, AppState, View } from 'react-native';
import { useLocalSearchParams } from 'expo-router';
import { getCaptureQueueStore } from '../savesphere/capture/queue';
import { notifyCaptureQueueChanged, observeCaptureUpload, requestCaptureUpload, subscribeCaptureQueue } from '../savesphere/capture/capture-runtime';
import { clearPickerCopies, pickDocuments, pickPhotos, takePhoto, type PickResult } from '../savesphere/capture/pickers';
import { describeQueue, reconcileCaptureQueue, type CaptureEntryView } from '../savesphere/capture/reconcile';
import type { DrainResult } from '../savesphere/capture/runner';
import {
  DISCARD_WARNING, EMPTY_FORM, MODE_CHOICES, NO_DISCARD, askDiscard, buildDraft, cancelDiscard, canUploadNow, captureAvailability, captureBanner, checkLink, checkNote, confirmedDiscard,
  createErrorMessage, describeAck, describeDrain, droppedFilesMessage, initialMode, mergePickedFiles, parseCaptureRouteParams, queueHeadline, sharedNotice, toCaptureRows,
  type AckInfo, type CaptureForm, type CaptureRowModel, type DiscardState,
} from '../savesphere/capture/screen-model';
import type { CaptureMode } from '../savesphere/capture/capture-link';
import { useSaveSphere } from '../savesphere/use-savesphere';
import { useWorkbench } from '../state/workbench-provider';
import { Button, Field, Label, Screen, Section } from '../ui/primitives';
import { SaveSphereScanSection } from '../ui/savesphere-scan';
import { SaveStateChip, toneColor } from '../ui/savesphere-parts';

/**
 * The Android capture screen (32-SS3, Milestone 902 part C, PD-164, PD-186): Note, Link and Photo and files, an optional remark, and the Waiting to upload list. Save writes the capture to the
 * file queue and answers `locally saved` before anything touches the network; the upload is a separate step (the Kotlin upload job, Milestone 903, or the foreground drain for Upload now). Draft text lives in this
 * component's state only: it is never stored, logged or put in a link. The rules are in `capture/screen-model.ts`; this file only renders them.
 */
export function SaveSphereCaptureScreen() {
  const { theme } = useWorkbench();
  const params = useLocalSearchParams<{ mode?: string; shared?: string }>();
  const link = useMemo(() => parseCaptureRouteParams(params), [params.mode, params.shared]);
  const { runtime, snapshot } = useSaveSphere();
  const [form, setForm] = useState<CaptureForm>({ ...EMPTY_FORM, mode: initialMode(link) });
  const [ack, setAck] = useState<AckInfo | null>(null);
  const [problem, setProblem] = useState<string>();
  const [pickNotice, setPickNotice] = useState<string>();
  const [entries, setEntries] = useState<readonly CaptureEntryView[]>([]);
  const [queueError, setQueueError] = useState<string>();
  const [drain, setDrain] = useState<DrainResult | null>(null);
  const [saving, setSaving] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [discard, setDiscard] = useState<DiscardState>(NO_DISCARD);
  const [rowError, setRowError] = useState<string>();
  const alive = useRef(true);
  const ticket = useRef(0);

  // A route that names a mode while this screen is open (the widget or the tile, Milestone 903) switches to it.
  useEffect(() => { if (link.mode !== undefined) setForm(current => ({ ...current, mode: link.mode as CaptureMode })); }, [link.mode]);

  const refresh = useCallback(async (reconcile = false) => {
    const mine = ++ticket.current;
    const store = getCaptureQueueStore();
    try {
      const next = reconcile ? (await reconcileCaptureQueue(store, Date.now())).entries : describeQueue(await store.scan());
      if (alive.current && mine === ticket.current) { setEntries(next); setQueueError(undefined); }
    } catch { if (alive.current && mine === ticket.current) setQueueError('The waiting list could not be read from this phone.'); }
  }, []);

  const upload = useCallback(async (force: boolean) => {
    setUploading(true);
    try {
      // The only way this screen uploads (PD-186): the Kotlin job is the uploader, so a save, an open and a return to the foreground schedule it; Upload now and Retry (`force`) take the
      // foreground drain, which never runs beside the job.
      const result = await requestCaptureUpload(runtime, force ? { force: true } : undefined);
      if (alive.current) setDrain(result);
    } finally {
      if (alive.current) setUploading(false);
      await refresh();
    }
  }, [runtime, refresh]);

  useEffect(() => {
    alive.current = true;
    void refresh(true).then(() => upload(false));
    const stop = subscribeCaptureQueue(() => { void refresh(); });
    const state = AppState.addEventListener('change', next => {
      if (next === 'active') void refresh(true).then(() => upload(false));
    });
    return () => { alive.current = false; stop(); state.remove(); };
  }, [refresh, upload]);

  // While captures wait, the job uploads them with no help from this screen: read the queue (and why the job stopped, if it did) now and then, so the list moves on its own.
  const anyWaiting = entries.some(entry => entry.state !== 'failed' && entry.state !== 'unreadable');
  useEffect(() => {
    if (!anyWaiting) return undefined;
    const timer = setInterval(() => {
      void refresh();
      void observeCaptureUpload().then(result => { if (alive.current && result !== null) setDrain(result); });
    }, 3000);
    return () => clearInterval(timer);
  }, [anyWaiting, refresh]);

  const edit = (change: Partial<CaptureForm>) => { setForm(current => ({ ...current, ...change })); setAck(null); setProblem(undefined); };
  const built = buildDraft(form);
  const noteCheck = form.mode === 'note' ? checkNote(form.text) : null;
  const linkCheck = form.mode === 'link' ? checkLink(form.link) : null;

  const save = async () => {
    if (!built.ok) { setProblem(built.message); return; }
    setSaving(true); setProblem(undefined);
    const started = Date.now();
    try {
      await getCaptureQueueStore().create(built.draft);
      const info = describeAck(started, Date.now(), built.draft.files?.length ?? 0);
      setAck(info);
      AccessibilityInfo.announceForAccessibility(info.announcement);
      setForm(current => ({ ...EMPTY_FORM, mode: current.mode }));
      void clearPickerCopies(built.draft.files ?? []);
      notifyCaptureQueueChanged();
      void upload(false);
    } catch (error) { setProblem(createErrorMessage(error)); }
    finally { setSaving(false); }
  };

  const pick = async (picker: () => Promise<PickResult>) => {
    setPickNotice(undefined); setProblem(undefined);
    const result = await picker();
    if (result.status === 'picked') {
      const merged = mergePickedFiles(form.files, result.files);
      setForm(current => ({ ...current, files: mergePickedFiles(current.files, result.files).files })); setAck(null);
      setPickNotice(droppedFilesMessage(merged.dropped) ?? undefined);
    } else if (result.status === 'denied') setPickNotice('Camera permission is needed to take a photo. Choose a photo from your library instead.');
    else if (result.status === 'unavailable') setPickNotice('This picker is not available on this device.');
  };

  const retry = async (key: string) => {
    setRowError(undefined);
    try { await getCaptureQueueStore().retry(key); notifyCaptureQueueChanged(); void upload(true); }
    catch { setRowError('That capture could not be retried. Try again.'); }
  };
  const confirmDiscard = async (key: string) => {
    const target = confirmedDiscard(discard, key);
    setDiscard(cancelDiscard());
    if (target === null) return;
    setRowError(undefined);
    try { await getCaptureQueueStore().discard(target, true); notifyCaptureQueueChanged(); }
    catch { setRowError('That capture could not be discarded. Try again.'); }
  };

  const availability = captureAvailability(snapshot);
  const banner = captureBanner(availability, drain);
  const now = Date.now();
  const rows = toCaptureRows(entries, now, link.shared ?? null);
  const notice = sharedNotice(entries, link.shared ?? null);
  const drainLine = describeDrain(drain);
  const uploadable = canUploadNow(entries, availability);

  return <Screen>
    {banner !== null && <View testID="capture-banner" accessible accessibilityRole="alert" accessibilityLabel={`${banner.title}. ${banner.message}`} style={{ borderWidth: 1, borderColor: toneColor(theme, banner.tone), borderRadius: theme.metrics.radius, padding: theme.metrics.spaceNormal, gap: theme.metrics.spaceMicro }}>
      <Label style={{ color: toneColor(theme, banner.tone), fontWeight: '700' }}>{banner.title}</Label>
      <Label muted>{banner.message}</Label>
    </View>}
    {notice !== null && <Label testID="capture-shared-notice" accessibilityLiveRegion="polite">{notice}</Label>}

    <Section title="Capture">
      <View accessibilityRole="tablist" style={{ flexDirection: 'row', flexWrap: 'wrap', gap: theme.metrics.spaceNormal }}>
        {MODE_CHOICES.map(choice => <Button key={choice.id} testID={`capture-mode-${choice.id}`} title={choice.label} hint={choice.hint} selected={form.mode === choice.id} onPress={() => edit({ mode: choice.id })} />)}
      </View>

      {form.mode === 'note' && <>
        <Field testID="capture-note" label="Note" value={form.text} onChangeText={text => edit({ text })} multiline textAlignVertical="top" autoCorrect autoCapitalize="sentences" placeholder="Type or paste a note" style={{ minHeight: theme.metrics.controlHeight * 3 }} />
        {noteCheck !== null && !noteCheck.ok && !noteCheck.empty && <Label accessibilityRole="alert" style={{ color: theme.status.error }}>! {noteCheck.message}</Label>}
        {noteCheck?.ok === true && <Label muted>{noteCheck.summary}</Label>}
      </>}

      {form.mode === 'link' && <>
        <Field testID="capture-link" label="Link" value={form.link} onChangeText={text => edit({ link: text })} keyboardType="url" autoCorrect={false} autoCapitalize="none" placeholder="https://example.com/page" />
        {linkCheck !== null && !linkCheck.ok && !linkCheck.empty && <Label accessibilityRole="alert" style={{ color: theme.status.error }}>! {linkCheck.message}</Label>}
        {linkCheck?.ok === true && <Label muted accessibilityLiveRegion="polite">{linkCheck.summary}</Label>}
      </>}

      {form.mode === 'photo' && <>
        <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: theme.metrics.spaceNormal }}>
          <Button testID="capture-take-photo" title="Take a photo" hint="Opens the camera" onPress={() => { void pick(takePhoto); }} />
          <Button testID="capture-pick-photos" title="Choose photos" hint="Opens the photo picker" onPress={() => { void pick(pickPhotos); }} />
          <Button testID="capture-pick-files" title="Choose files" hint="Opens the file picker" onPress={() => { void pick(pickDocuments); }} />
        </View>
        {form.files.length === 0 && <Label muted>Nothing chosen yet. Photos and files are copied onto this phone when you save.</Label>}
        {form.files.map(file => <View key={file.sourceUri} style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: theme.metrics.spaceNormal }}>
          <Label style={{ flex: 1 }} numberOfLines={2}>{file.name}</Label>
          <Button title="Remove" accessibilityLabel={`Remove ${file.name}`} onPress={() => edit({ files: form.files.filter(existing => existing.sourceUri !== file.sourceUri) })} />
        </View>)}
        {pickNotice !== undefined && <Label accessibilityRole="alert" accessibilityLiveRegion="polite">{pickNotice}</Label>}
      </>}

      <Field testID="capture-remark" label="Remark (optional)" value={form.remark} onChangeText={remark => edit({ remark })} autoCapitalize="sentences" placeholder="Why you are keeping this" />
      {problem !== undefined && <Label testID="capture-problem" accessibilityRole="alert" style={{ color: theme.status.error }}>! {problem}</Label>}
      <Button testID="capture-save" title={saving ? 'Saving…' : 'Save to this phone'} hint="Keeps it on this phone first, then uploads it to your Hub" disabled={saving || !built.ok} onPress={() => { void save(); }} />
      {ack !== null && <View testID="capture-ack" accessible accessibilityLiveRegion="polite" accessibilityLabel={ack.announcement} style={{ gap: theme.metrics.spaceMicro }}>
        <SaveStateChip chip={{ state: 'locally-saved', label: ack.label, tone: 'warn', accessibilityLabel: `Save state: ${ack.label}` }} />
        <Label muted>{ack.announcement}</Label>
      </View>}
    </Section>

    <SaveSphereScanSection />

    <Section title="Waiting to upload">
      <Label testID="capture-headline" muted accessibilityLiveRegion="polite">{queueHeadline(entries)}</Label>
      {drainLine !== null && <Label muted>{drainLine}</Label>}
      {queueError !== undefined && <Label accessibilityRole="alert" style={{ color: theme.status.error }}>! {queueError}</Label>}
      {rowError !== undefined && <Label accessibilityRole="alert" style={{ color: theme.status.error }}>! {rowError}</Label>}
      <Button testID="capture-upload-now" title={uploading ? 'Uploading…' : 'Upload now'} hint={uploadable ? 'Sends the waiting captures to your Hub' : 'Nothing can be sent right now'} disabled={uploading || !uploadable} onPress={() => { void upload(true); }} />
      {rows.map(row => <WaitingRow key={row.key} row={row} confirming={discard.pendingKey === row.key} onRetry={() => { void retry(row.key); }}
        onAskDiscard={() => setDiscard(askDiscard(row.key))} onCancelDiscard={() => setDiscard(cancelDiscard())} onConfirmDiscard={() => { void confirmDiscard(row.key); }} />)}
    </Section>
  </Screen>;
}

function WaitingRow({ row, confirming, onRetry, onAskDiscard, onCancelDiscard, onConfirmDiscard }: {
  readonly row: CaptureRowModel; readonly confirming: boolean; readonly onRetry: () => void; readonly onAskDiscard: () => void; readonly onCancelDiscard: () => void; readonly onConfirmDiscard: () => void;
}) {
  const { theme } = useWorkbench();
  return <View testID={`capture-row-${row.key}`} style={{
    gap: theme.metrics.spaceNormal, padding: theme.metrics.spaceNormal, borderRadius: theme.metrics.radius, borderWidth: row.highlighted ? theme.metrics.focusWidth : 1, borderColor: row.highlighted ? theme.colors.accent : theme.colors.border,
  }}>
    <View accessible accessibilityLabel={row.accessibilityLabel} style={{ gap: theme.metrics.spaceMicro }}>
      <Label style={{ fontWeight: '600' }} numberOfLines={2}>{row.preview}</Label>
      <Label muted style={{ fontSize: theme.metrics.textUiSm }}>{row.detail}</Label>
      <SaveStateChip chip={{ state: row.state === 'unreadable' ? 'failed' : row.state, label: row.label, tone: row.tone, accessibilityLabel: `Save state: ${row.label}` }} />
      {row.failureMessage !== null && <Label accessibilityRole="alert" style={{ color: theme.status.error, fontSize: theme.metrics.textUiSm }}>! {row.failureMessage}</Label>}
    </View>
    {confirming
      ? <View style={{ gap: theme.metrics.spaceNormal }}>
        <Label accessibilityRole="alert">{DISCARD_WARNING}</Label>
        <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: theme.metrics.spaceNormal }}>
          <Button testID={`capture-discard-confirm-${row.key}`} title="Discard capture" accessibilityLabel={`Confirm discard of ${row.preview}`} onPress={onConfirmDiscard} />
          <Button title="Keep it" onPress={onCancelDiscard} />
        </View>
      </View>
      : <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: theme.metrics.spaceNormal }}>
        {row.canRetry && <Button testID={`capture-retry-${row.key}`} title="Retry" accessibilityLabel={`Retry ${row.preview}`} onPress={onRetry} />}
        <Button testID={`capture-discard-${row.key}`} title="Discard" accessibilityLabel={`Discard ${row.preview}`} hint="Asks before removing it" onPress={onAskDiscard} />
      </View>}
  </View>;
}
