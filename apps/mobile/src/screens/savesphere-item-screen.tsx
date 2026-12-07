import { useCallback, useEffect, useState } from 'react';
import { View } from 'react-native';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { shareFile } from '../kit/file-io';
import {
  MARK_REVIEWED_NEEDS_HUB, attachmentFailure, itemFlags, itemTitle, reviewReason, saveChip, toAttachmentRow, toBacklinks, toBody, visibleAttachments, TYPE_LABELS,
  type AttachmentRowModel, type BacklinkModel, type BodyModel,
} from '../savesphere/item-model';
import type { AttachmentRow } from '../savesphere/query';
import type { ReplicaItem } from '../savesphere/types';
import { useSaveSphere } from '../savesphere/use-savesphere';
import { useWorkbench } from '../state/workbench-provider';
import { ActionButton, Button, Label, Screen, Section } from '../ui/primitives';
import { SaveStateChip, toneColor } from '../ui/savesphere-parts';

interface Loaded {
  readonly item: ReplicaItem;
  readonly notebooks: readonly string[];
  readonly body: BodyModel;
  readonly attachments: readonly AttachmentRow[];
  readonly backlinks: readonly BacklinkModel[];
  readonly chip: ReturnType<typeof saveChip>;
}

/**
 * One item, read-only (Milestone 880): title, tags, notebooks, the PD-164 save-state chip, the Needs review reason, the note text as plain paragraphs from the derived passages
 * (native code never runs Yjs; Milestone 881 replaces the body with the editor WebView), attachments with their availability, and backlinks.
 */
export function SaveSphereItemScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const { theme } = useWorkbench();
  const router = useRouter();
  const { runtime, snapshot, revision } = useSaveSphere();
  const [loaded, setLoaded] = useState<Loaded | null | undefined>(undefined);
  const [showRemoved, setShowRemoved] = useState(false);

  useEffect(() => {
    if (runtime === null || !id) return undefined;
    let active = true;
    void (async () => {
      const replica = runtime.replica;
      const item = await replica.getItem(id);
      if (item === null) { if (active) setLoaded(null); return; }
      const [collections, passages, stale, attachments, backlinks, saves] = await Promise.all([
        replica.listCollections({ includeTrashed: true }), replica.listPassages(id), replica.staleDerivedDocs(), replica.listAttachments(id), replica.backlinks(id), replica.itemSaveStates([id]),
      ]);
      if (!active) return;
      const names = new Map(collections.map(c => [c.id, c.name]));
      setLoaded({
        item, notebooks: item.collectionIds.map(cid => names.get(cid)).filter((n): n is string => n !== undefined), body: toBody(item, passages, stale.includes(id)),
        attachments, backlinks: toBacklinks(backlinks), chip: saveChip(saves[0]),
      });
    })().catch(() => { if (active) setLoaded(null); });
    return () => { active = false; };
  }, [runtime, id, revision]);

  const open = useCallback(async (model: AttachmentRowModel) => {
    if (runtime === null) return { ok: false as const, reason: 'SaveSphere is not available.' };
    try {
      const attachment = (await runtime.replica.getAttachment(model.id));
      if (attachment === null) return { ok: false as const, reason: attachmentFailure({ reason: 'not-synced' }) };
      if (attachment.blob !== 'present') {
        const engine = runtime.engine();
        if (engine === null) return { ok: false as const, reason: attachmentFailure({ reason: 'not-synced' }) };
        await engine.fetchAttachment(model.id);
      }
      const uri = await runtime.files.uriOf(attachment.sha256);
      if (uri === null) return { ok: false as const, reason: attachmentFailure({ reason: 'not-synced' }) };
      await runtime.replica.touchBlob(attachment.sha256);
      await shareFile(uri, attachment.mediaType, attachment.name);
      return { ok: true as const, value: undefined };
    } catch (error) { return { ok: false as const, reason: attachmentFailure(error) }; }
  }, [runtime]);

  if (loaded === undefined) return <Screen><Label muted accessibilityLiveRegion="polite">Loading…</Label></Screen>;
  if (loaded === null) return <Screen><Section title="Not on this device"><Label>This item is not on this device. It may have been removed, or it has not synced yet.</Label><Button title="Back to SaveSphere" onPress={() => router.back()} /></Section></Screen>;
  const { item, body } = loaded;
  const flags = itemFlags(item);
  const offline = snapshot === null || !snapshot.connected || (snapshot.last?.outcome === 'failed' && snapshot.last.error?.kind === 'unavailable');
  const freeBytes = snapshot === null ? null : Math.max(0, snapshot.usage.budgetBytes - snapshot.usage.usedBytes);
  const context = { offline, freeBytes };
  const attachments = visibleAttachments(loaded.attachments, showRemoved).map(a => toAttachmentRow(a, context));
  const removed = loaded.attachments.length - visibleAttachments(loaded.attachments, false).length;
  const reason = item.needsReview ? reviewReason(item) : null;
  return <Screen>
    <View style={{ gap: theme.metrics.spaceNormal }}>
      <Label accessibilityRole="header" style={{ fontSize: theme.metrics.textUi + theme.metrics.spaceNormal, fontWeight: '700' }}>{itemTitle(item)}</Label>
      <Label muted>{[TYPE_LABELS[item.type], ...flags].join(' · ')}</Label>
      <SaveStateChip chip={loaded.chip} />
      {item.tags.length > 0 && <Label accessibilityLabel={`Tags: ${item.tags.join(', ')}`}>{item.tags.map(tag => `#${tag}`).join('  ')}</Label>}
      {loaded.notebooks.length > 0 && <Label accessibilityLabel={`Notebooks: ${loaded.notebooks.join(', ')}`}>Notebooks: {loaded.notebooks.join(', ')}</Label>}
    </View>
    {reason !== null && <Section title="Needs review">
      <Label style={{ color: toneColor(theme, 'warn') }}>{reason.text}</Label>
      <Label muted>{reason.hint}</Label>
      {reason.link !== null && <Button title={reason.link.label} onPress={() => router.push(`/savesphere/${reason.link!.itemId}`)} />}
      <Label muted>{MARK_REVIEWED_NEEDS_HUB}</Label>
    </Section>}
    {item.type === 'note' && <Section title="Text">
      {body.caution !== null && <Label muted accessibilityLiveRegion="polite">{body.caution}</Label>}
      {body.blocks.map(block => <Label key={block.blockId} accessibilityRole={block.kind === 'heading' ? 'header' : undefined} selectable style={block.kind === 'heading' ? { fontWeight: '700', fontSize: theme.metrics.textUi + theme.metrics.spaceMicro } : undefined}>{block.text}</Label>)}
      <Label muted>{body.editingNote}</Label>
    </Section>}
    {loaded.attachments.length > 0 && <Section title="Attachments">
      {attachments.map(model => <View key={model.id} style={{ gap: theme.metrics.spaceMicro }} accessible={false}>
        <Label style={{ fontWeight: '600' }}>{model.name}{model.trashed ? ' (removed)' : ''}</Label>
        <Label muted>{[model.roleLabel, model.mediaType, model.sizeLabel, model.availability.label].join(' · ')}</Label>
        {model.availability.note !== null && <Label muted>{model.availability.note}</Label>}
        <ActionButton title={model.actionLabel} disabled={!model.availability.canOpen} onPress={() => open(model)} />
      </View>)}
      {removed > 0 && <Button title={showRemoved ? 'Hide removed attachments' : `Show ${removed} removed`} onPress={() => setShowRemoved(value => !value)} />}
    </Section>}
    {loaded.backlinks.length > 0 && <Section title="Linked from">
      {loaded.backlinks.map(link => <Button key={link.itemId} title={link.note === null ? link.title : `${link.title} (${link.note})`} accessibilityLabel={link.accessibilityLabel} hint="Open item" onPress={() => router.push(`/savesphere/${link.itemId}`)} />)}
    </Section>}
  </Screen>;
}
