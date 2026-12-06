import { ChangeDetectionStrategy, Component, ElementRef, ViewEncapsulation, computed, effect, inject, input, signal, untracked, viewChild } from '@angular/core';
import { Router, RouterLink } from '@angular/router';
import { Editor } from '@tiptap/core';
import type * as Y from 'yjs';
import { createNoteDoc, repairDuplicateBlockIds } from '@dude/savesphere-doc';
import { createEditorCommands, createSaveSphereExtensions, nextToolbarIndex, normalizeLinkHref, readToolbarState, toolbarView } from '@dude/savesphere-editor';
import type { EditorCommands, EditorToolbarState, ToolbarButtonView } from '@dude/savesphere-editor';
import { SaveSphereDocSession } from '../../../core/savesphere/doc-session';
import { SAVESPHERE_DOC_TRANSPORT } from '../../../core/savesphere/savesphere-doc.token';
import { StatusGlyph } from '../../../shared/components/status-glyph/status-glyph';
import { SaveSphereStateChip } from '../savesphere-state-chip/savesphere-state-chip';
import { ensureKatexStylesheet } from './katex-styles';

const IDLE_TOOLBAR: EditorToolbarState = {
  bold: false, italic: false, strike: false, code: false, link: false, heading: null, bulletList: false, orderedList: false, taskList: false,
  blockquote: false, codeBlock: false, mathBlock: false, table: false, canUndo: false, canRedo: false,
};

const ITEM_ID = /^[A-Za-z0-9_-]{1,64}$/;

const EMPHASIS: Readonly<Record<string, string>> = { bold: 'font-bold', italic: 'italic', strike: 'line-through', mono: 'font-mono' };

/**
 * The note body: a Tiptap editor bound to a Yjs document that syncs live over the Hub document socket (Milestone 871, PD-157, PD-163, PD-164). Loaded lazily
 * (`@defer` in the detail shell), so Tiptap, ProseMirror, Yjs and KaTeX are never in the main bundle; KaTeX itself is a further lazy chunk fetched when a
 * note holds math, and its stylesheet is a lazy asset linked on demand when the editor opens (`katex-styles.ts`; never a root `*.css`, and too big for a component style). Document and socket live in `SaveSphereDocSession`
 * (`core/savesphere/doc-session.ts`), which owns the save state of the body.
 *
 * The editor is built once the Hub's state has been applied (an empty document is never shown for a note that has content), repairs duplicate block IDs
 * in a local-origin transaction on open (PD-162; skipped when read-only, so a trashed note is never touched), and is editable only while the socket is live
 * and nothing the Hub refused is waiting to be discarded (Hub web writes are online-only, PD-053). The save-state chip is labelled "Body" so it is never
 * confused with the details chip above it.
 */
@Component({
  selector: 'app-savesphere-editor',
  imports: [StatusGlyph, SaveSphereStateChip, RouterLink],
  templateUrl: './savesphere-editor.html',
  styleUrl: './savesphere-editor.css',
  encapsulation: ViewEncapsulation.None,
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class SaveSphereEditor {
  private readonly transport = inject(SAVESPHERE_DOC_TRANSPORT);
  private readonly router = inject(Router);

  /** The note to edit. */
  readonly itemId = input.required<string>();
  /** A trashed note: the body is shown but never edited, never repaired and never uploaded. */
  readonly readOnly = input(false);

  private readonly surface = viewChild<ElementRef<HTMLElement>>('surface');
  private readonly toolbarEl = viewChild<ElementRef<HTMLElement>>('toolbar');
  private readonly linkInput = viewChild<ElementRef<HTMLInputElement>>('linkInput');

  /** Bumped by "Discard unsaved changes and reload": a fresh document and session for the same note. */
  private readonly generation = signal(0);
  protected readonly session = signal<SaveSphereDocSession | null>(null);
  private readonly editor = signal<Editor | null>(null);
  private doc: Y.Doc | null = null;
  private commands: EditorCommands | null = null;

  protected readonly toolbarState = signal<EditorToolbarState>(IDLE_TOOLBAR);
  protected readonly buttons = computed<readonly ToolbarButtonView[]>(() => toolbarView(this.toolbarState()));
  protected readonly activeButton = signal(0);
  protected readonly linkOpen = signal(false);
  protected readonly linkDraft = signal('');
  protected readonly linkError = signal<string | null>(null);

  protected readonly synced = computed(() => this.session()?.synced() ?? false);
  protected readonly issue = computed(() => this.session()?.issue() ?? null);
  protected readonly connection = computed(() => this.session()?.connection() ?? 'connecting');
  protected readonly editable = computed(() => !this.readOnly() && (this.session()?.writable() ?? false));
  protected readonly canRetry = computed(() => {
    const session = this.session();
    if (session === null || session.blocked()) return false;
    const connection = session.connection();
    return connection === 'reconnecting' || connection === 'connecting' || connection === 'refused' || session.saveStatus().state === 'failed';
  });
  protected readonly needsSignIn = computed(() => this.issue()?.error.kind === 'unauthorized');
  protected readonly emphasis = EMPHASIS;

  constructor() {
    effect((onCleanup) => {
      const itemId = this.itemId();
      this.generation();
      untracked(() => this.start(itemId));
      onCleanup(() => untracked(() => this.stop()));
    });
    effect(() => {
      const session = this.session();
      const surface = this.surface();
      if (session === null || surface === undefined || !session.synced()) return;
      untracked(() => {
        if (this.editor() === null) this.build(session, surface.nativeElement);
      });
    });
    effect(() => {
      const editor = this.editor();
      const editable = this.editable();
      if (editor !== null && !editor.isDestroyed) editor.setEditable(editable, false);
    });
  }

  // ---- Lifecycle ---------------------------------------------------------------------------------------------------------------------------------------

  private start(itemId: string): void {
    const doc = createNoteDoc();
    this.doc = doc;
    this.session.set(new SaveSphereDocSession({ itemId, doc, transport: this.transport }));
  }

  private stop(): void {
    this.editor()?.destroy();
    this.editor.set(null);
    this.commands = null;
    this.session()?.destroy();
    this.session.set(null);
    this.doc?.destroy();
    this.doc = null;
    this.toolbarState.set(IDLE_TOOLBAR);
    this.linkOpen.set(false);
  }

  private build(session: SaveSphereDocSession, element: HTMLElement): void {
    const doc = this.doc;
    if (doc === null) return;
    ensureKatexStylesheet(document);
    // PD-162: duplicate block IDs left by concurrent splits are repaired when the note is opened, in a local-origin transaction with derived IDs.
    // A read-only (trashed) note is not touched: the Hub repairs its own copy when it opens the document.
    if (!this.readOnly()) repairDuplicateBlockIds(doc);
    const editor = new Editor({
      element,
      extensions: createSaveSphereExtensions({ document: doc }),
      editable: !this.readOnly() && session.writable(),
      editorProps: { attributes: { class: 'dude-prose', 'aria-label': 'Note body', 'aria-multiline': 'true' } },
    });
    const refresh = (): void => this.toolbarState.set(readToolbarState(editor));
    editor.on('transaction', refresh);
    editor.on('selectionUpdate', refresh);
    this.commands = createEditorCommands(editor);
    this.editor.set(editor);
    refresh();
  }

  // ---- Toolbar -----------------------------------------------------------------------------------------------------------------------------------------

  protected press(view: ToolbarButtonView): void {
    if (!view.available || !this.editable() || this.commands === null) return;
    view.item.run(this.commands);
  }

  protected onToolbarKeydown(event: KeyboardEvent): void {
    const toolbar = this.toolbarEl()?.nativeElement;
    if (toolbar === undefined) return;
    const buttons = [...toolbar.querySelectorAll<HTMLButtonElement>('button[data-toolbar-button]')];
    const from = buttons.indexOf(event.target as HTMLButtonElement);
    const next = nextToolbarIndex(event.key, from < 0 ? 0 : from, buttons.length);
    if (next === null) return;
    event.preventDefault();
    this.activeButton.set(next);
    buttons[next]?.focus();
  }

  protected toggleLink(): void {
    if (this.linkOpen()) {
      this.closeLink();
      return;
    }
    const editor = this.editor();
    const current = editor === null ? '' : String((editor.getAttributes('link') as { href?: unknown }).href ?? '');
    this.linkDraft.set(current);
    this.linkError.set(null);
    this.linkOpen.set(true);
    queueMicrotask(() => this.linkInput()?.nativeElement.focus());
  }

  protected onLinkInput(event: Event): void {
    this.linkDraft.set((event.target as HTMLInputElement).value);
    this.linkError.set(null);
  }

  protected applyLink(): void {
    const href = normalizeLinkHref(this.linkDraft());
    if (href === null) {
      this.linkError.set('Enter a web or mail address (https://, http:// or mailto:).');
      return;
    }
    if (this.commands?.setLink(href)) this.closeLink();
    else this.linkError.set('That link could not be applied here.');
  }

  protected removeLink(): void {
    this.commands?.unsetLink();
    this.closeLink();
  }

  protected closeLink(): void {
    this.linkOpen.set(false);
    this.linkError.set(null);
    this.editor()?.commands.focus();
  }

  // ---- Surface -----------------------------------------------------------------------------------------------------------------------------------------

  /**
   * Links never navigate on their own while editing (a click places the caret): Ctrl or Cmd plus click opens a web link in a new tab, and a wikilink to a
   * known item opens that item; in a read-only body a plain click does the same.
   */
  protected onSurfaceClick(event: MouseEvent): void {
    const target = event.target as HTMLElement | null;
    const follow = !this.editable() || event.ctrlKey || event.metaKey;
    if (!follow || target === null) return;
    const wikilink = target.closest<HTMLElement>('a[data-wikilink]');
    if (wikilink) {
      const id = wikilink.getAttribute('data-target-item-id') ?? '';
      if (ITEM_ID.test(id)) {
        event.preventDefault();
        void this.router.navigate(['/savesphere', id]);
      }
      return;
    }
    const anchor = target.closest<HTMLAnchorElement>('a[href]');
    const href = anchor?.getAttribute('href') ?? null;
    if (href !== null && /^(https?:|mailto:)/i.test(href)) {
      event.preventDefault();
      window.open(href, '_blank', 'noopener,noreferrer');
    }
  }

  // ---- Banner actions ----------------------------------------------------------------------------------------------------------------------------------

  protected retry(): void {
    this.session()?.retry();
  }

  /** The Hub refused a change this copy holds: drop it, reload the saved note and carry on. */
  protected discard(): void {
    this.generation.update((value) => value + 1);
  }
}
