import type {
  DesktopEditorAttention, DesktopEditorSaveEvent, DesktopEditorSession, DesktopMirrorIncomingEvent,
} from '@dude-devtools/contracts/shared/models/platform-bridge.model';

/**
 * Pure rules of the external-editor round-trip's screen and of its hand-off to the mirror's merge (32-SS3, Milestone 921, PD-196). No Angular, no bridge, no clock: the indicator is a view model (a glyph
 * and a WORD, never colour alone), the sentences are fixed (closed reasons only; no path, no content, no name ever appears in them), and a save event from main is mapped onto the mirror's incoming event so
 * the SAME handler (`MirrorIncomingHandler`: same-block check, `mergeText3`, `applyMarkdownEdit` with block IDs trusted only for our own front-matter-carrying copy) judges it.
 */

/** The pseudo grant id a save event carries when it enters the mirror's handler (there is no folder grant behind it). */
export const EDITOR_SESSION_SOURCE = 'external-editor';

/** A save of the editing copy, as the mirror's incoming handler takes it: a `changed` file whose journal state is `written` (the copy was written by DUDE-DevTools) and whose merge base is the session's. */
export function editorSaveToIncomingEvent(save: DesktopEditorSaveEvent): DesktopMirrorIncomingEvent {
  return {
    eventId: save.eventId, grantId: EDITOR_SESSION_SOURCE, kind: 'changed', path: 'external-editor-copy.md', oldPath: null, itemId: save.itemId, journalState: 'written',
    fileText: save.fileText, fileHash: save.fileHash, baseBody: save.baseBody, frontMatterRaw: save.frontMatterRaw,
  };
}

export const EDITOR_ATTENTION_TEXT: Readonly<Record<DesktopEditorAttention, { readonly headline: string; readonly detail: string }>> = {
  conflict: {
    headline: 'A save conflicts with changes made here',
    detail: 'A copy of the saved text was kept beside the file in the editing folder and nothing was overwritten. Edit and save again to retry, or stop editing.',
  },
  'too-large': { headline: 'The saved file is too large to bring back', detail: 'Notes edited in another app can be up to 2 MiB. Make it smaller and save again, or stop editing.' },
  'not-text': { headline: 'The saved file is not UTF-8 text', detail: 'Save it as UTF-8 and try again, or stop editing.' },
  'file-missing': { headline: 'The editing copy was moved or deleted', detail: 'Save it again from your app to bring it back, or stop editing.' },
  'not-applied': { headline: 'The last save could not be brought back', detail: 'The note was not changed. Save again to retry, or stop editing.' },
};

export interface EditorIndicator {
  readonly glyph: 'info' | 'warning' | 'busy';
  /** The state in one word; the glyph never stands alone. */
  readonly word: 'Editing' | 'Needs attention' | 'Saving';
  readonly headline: string;
  readonly detail: string | null;
  /** The text a polite live region announces when the state changes. */
  readonly announce: string;
  /** Whether the Stop button should offer to discard (a save is held only by the copy). */
  readonly offerDiscard: boolean;
  readonly stopLabel: string;
}

export interface EditorIndicatorOptions {
  /** Stop was pressed and the last save is going back. */
  readonly stopping: boolean;
  /** Stop was pressed and the last save could not be applied. */
  readonly stopRefused: boolean;
  readonly now: number;
}

const ago = (iso: string, now: number): string => {
  const seconds = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
  if (!Number.isFinite(seconds)) return 'just now';
  if (seconds < 60) return 'just now';
  if (seconds < 3600) return `${Math.floor(seconds / 60)} min ago`;
  if (seconds < 86_400) return `${Math.floor(seconds / 3600)} h ago`;
  return `${Math.floor(seconds / 86_400)} d ago`;
};

/** The indicator for a session, or null when the note has none. */
export function describeEditorSession(session: DesktopEditorSession | undefined, options: EditorIndicatorOptions): EditorIndicator | null {
  if (session === undefined) return null;
  if (session.state === 'needs-attention' && session.reason !== null) {
    const text = EDITOR_ATTENTION_TEXT[session.reason];
    const detail = options.stopRefused ? `${text.detail} Stopping now discards the saved text that is not in the note.` : text.detail;
    return {
      glyph: 'warning', word: 'Needs attention', headline: text.headline, detail, announce: `Needs attention. ${text.headline}.`, offerDiscard: true,
      stopLabel: options.stopRefused ? 'Stop and discard' : 'Stop editing',
    };
  }
  if (options.stopping) {
    return { glyph: 'busy', word: 'Saving', headline: 'Bringing your last save back before stopping', detail: null, announce: 'Saving. Bringing your last save back before stopping.', offerDiscard: false, stopLabel: 'Stop editing' };
  }
  const synced = session.lastSyncedAt === null ? 'No save has come back yet.' : `Last save came back ${ago(session.lastSyncedAt, options.now)}.`;
  return {
    glyph: 'info', word: 'Editing', headline: 'Editing in your default app - changes sync back', detail: `${synced} Changes made here and in the app are merged; a clash keeps both.`,
    announce: 'Editing in your default app. Changes sync back.', offerDiscard: false, stopLabel: 'Stop editing',
  };
}

/** The sentence for a closed `open` or `stop` failure. */
export const EDITOR_ERROR_TEXT: Readonly<Record<string, string>> = {
  'open-failed': 'No app could open the Markdown copy. Choose a default app for .md files in Windows, then try again.',
  limit: 'Too many notes are open in other apps. Stop editing one first.',
  'too-large': 'This note is too large to edit in another app (2 MiB at most).',
  trashed: 'This note is in the trash. Restore it first.',
  unavailable: 'Editing in another app is not available right now.',
};
export const editorErrorText = (code: string): string => EDITOR_ERROR_TEXT[code] ?? EDITOR_ERROR_TEXT['unavailable']!;
