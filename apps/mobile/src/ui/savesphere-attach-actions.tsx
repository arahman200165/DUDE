import { View } from 'react-native';
import type { NoteAttachKind } from '../savesphere/note-attach/model';
import { useWorkbench } from '../state/workbench-provider';
import { Button, Label } from './primitives';

/**
 * "Add image" and "Add file" on the Android note screen (32-SS4, Milestone 972, PD-223). Two buttons and one line of status; everything they do is `attachToNote` (`savesphere/note-attach`), which a
 * node spec pins. An image is also placed in the note at the caret; a file only joins the attachment list below the note.
 */
export interface SaveSphereAttachActionsProps {
  readonly busy: boolean;
  /** The last result in words (a refusal, or what was added), or null. */
  readonly message: string | null;
  readonly onAdd: (kind: NoteAttachKind) => void;
}

export function SaveSphereAttachActions({ busy, message, onAdd }: SaveSphereAttachActionsProps) {
  const { theme } = useWorkbench();
  const gap = theme.metrics.spaceMicro;
  return <View accessibilityLabel="Add to this note" style={{ gap }}>
    <View style={{ flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap }}>
      <Button title="Add image" disabled={busy} onPress={() => onAdd('image')} hint="Picks a PNG, JPEG, GIF or WebP picture and puts it in the note" />
      <Button title="Add file" disabled={busy} onPress={() => onAdd('file')} hint="Picks any file and adds it to this note's attachments" />
    </View>
    {busy && <Label muted accessibilityLiveRegion="polite">Adding…</Label>}
    {!busy && message !== null && <Label muted accessibilityLiveRegion="polite">{message}</Label>}
  </View>;
}
