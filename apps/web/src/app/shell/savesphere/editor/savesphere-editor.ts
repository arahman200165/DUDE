import { ChangeDetectionStrategy, Component, ElementRef, ViewEncapsulation, computed, effect, inject, input, signal, untracked, viewChild } from '@angular/core';
import { Router, RouterLink } from '@angular/router';
import { Editor } from '@tiptap/core';
import type * as Y from 'yjs';
import { BLOCK_ID_ATTR, INK_BLOCK_NODE_NAME, createNoteDoc, repairDuplicateBlockIds, type InkPaper } from '@dude-devtools/savesphere-doc';
import { InkAuthoringRegistry, createEditorCommands, createSaveSphereExtensions, editorCompatibility, nextToolbarIndex, normalizeLinkHref, readToolbarState, toolbarView, wikilinkPickerControls } from '@dude-devtools/savesphere-editor';
import type { EditorCommands, EditorToolbarState, InkLimitEvent, InkToolState, PickerAnchor, PickerView, ToolbarButtonView } from '@dude-devtools/savesphere-editor';
import { SaveSphereDocSession } from '../../../core/savesphere/doc-session';
import { SaveSphereInkSettings } from '../../../core/savesphere/savesphere-ink-settings.service';
import { SAVESPHERE_DOC_TRANSPORT } from '../../../core/savesphere/savesphere-doc.token';
import { SaveSphereStore } from '../../../core/savesphere/savesphere.store';
import { StatusGlyph } from '../../../shared/components/status-glyph/status-glyph';
import { SaveSphereStateChip } from '../savesphere-state-chip/savesphere-state-chip';
import { SaveSphereInkToolbar } from './ink-toolbar/ink-toolbar';
import { createInkToolState } from './ink-tool-state.factory';
import { ensureKatexStylesheet } from './katex-styles';

const IDLE_TOOLBAR: EditorToolbarState = {
  bold: false, italic: false, strike: false, code: false, link: false, heading: null, bulletList: false, orderedList: false, taskList: false,
  blockquote: false, codeBlock: false, mathBlock: false, table: false, canUndo: false, canRedo: false,
};

const PICKER_LIST_ID = 'savesphere-wikilink-list';
const ITEM_ID = /^[A-Za-z0-9_-]{1,64}$/;

/** The `[[` popup's state and where the caret was when it was last reported (viewport coordinates, null when there is no layout). */
interface PickerState {
  readonly view: PickerView;
  readonly anchor: PickerAnchor | null;
}

const POPUP_WIDTH = 288;

/** The ink tool state and registry of one editor instance (Milestone 970), and what the editor does when a stroke hits a limit. */
interface InkTools {
  readonly toolState: InkToolState;
  readonly registry: InkAuthoringRegistry;
}

/** A shown ink notice: a limit that stopped a stroke or paste, with "Continue in a new ink block" only where a new block helps (the block's own stroke limit). */
interface InkNotice {
  readonly message: string;
  readonly continueInNewBlock: (() => boolean) | null;
}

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
  imports: [StatusGlyph, SaveSphereStateChip, RouterLink, SaveSphereInkToolbar],
  templateUrl: './savesphere-editor.html',
  styleUrl: './savesphere-editor.css',
  encapsulation: ViewEncapsulation.None,
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class SaveSphereEditor {
  private readonly transport = inject(SAVESPHERE_DOC_TRANSPORT);
  private readonly router = inject(Router);
  private readonly store = inject(SaveSphereStore);
  private readonly inkSettings = inject(SaveSphereInkSettings);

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
  private disposeInk: (() => void) | null = null;

  protected readonly toolbarState = signal<EditorToolbarState>(IDLE_TOOLBAR);
  protected readonly buttons = computed<readonly ToolbarButtonView[]>(() => toolbarView(this.toolbarState()));
  protected readonly activeButton = signal(0);
  protected readonly linkOpen = signal(false);
  protected readonly linkDraft = signal('');
  protected readonly linkError = signal<string | null>(null);

  protected readonly synced = computed(() => this.session()?.synced() ?? false);
  protected readonly issue = computed(() => this.session()?.issue() ?? null);
  protected readonly connection = computed(() => this.session()?.connection() ?? 'connecting');
  /** The note was written by a newer editor schema (PD-223): shown read-only and untouched, with an "Update DUDE" notice. */
  protected readonly updateRequired = signal(false);
  protected readonly editable = computed(() => !this.readOnly() && !this.updateRequired() && (this.session()?.writable() ?? false));
  protected readonly canRetry = computed(() => {
    const session = this.session();
    if (session === null || session.blocked()) return false;
    const connection = session.connection();
    return connection === 'reconnecting' || connection === 'connecting' || connection === 'refused' || session.saveStatus().state === 'failed';
  });
  protected readonly needsSignIn = computed(() => this.issue()?.error.kind === 'unauthorized');
  protected readonly emphasis = EMPHASIS;

  /** Ink authoring (Milestone 970, PD-221): one tool state and registry per editor; the ink toolbar shows while the caret or the last pointer is in an ink block. */
  protected readonly commandsView = signal<EditorCommands | null>(null);
  protected readonly ink = signal<InkTools | null>(null);
  protected readonly inkFocus = signal(false);
  protected readonly inkSelected = signal(false);
  protected readonly inkBlockId = signal<string | null>(null);
  protected readonly inkPaper = signal<InkPaper>('none');
  protected readonly inkNotice = signal<InkNotice | null>(null);
  protected readonly inkToolbarVisible = computed(() => this.ink() !== null && !this.updateRequired() && !this.readOnly() && (this.inkFocus() || this.inkSelected()));
  protected readonly surfaceHost = computed(() => this.surface()?.nativeElement ?? null);

  /** The `[[` wikilink popup (Milestone 872): the editor owns the keys, this component draws the list with theme tokens and listbox roles. */
  protected readonly picker = signal<PickerState | null>(null);
  protected readonly pickerLeft = computed(() => {
    const anchor = this.picker()?.anchor;
    return anchor === null || anchor === undefined ? null : Math.max(8, Math.min(anchor.left, window.innerWidth - POPUP_WIDTH - 8));
  });
  protected readonly pickerTop = computed(() => {
    const anchor = this.picker()?.anchor;
    return anchor === null || anchor === undefined ? null : anchor.bottom + 4;
  });
  protected readonly pickerActiveId = computed(() => {
    const state = this.picker();
    return state !== null && state.view.selected >= 0 ? this.pickerOptionId(state.view.selected) : null;
  });
  protected readonly pickerStatus = computed(() => {
    const view = this.picker()?.view;
    if (view === undefined) return '';
    if (view.message !== null) return view.message;
    if (view.status === 'error') return 'Could not search your notes. You can still create the note.';
    if (view.status === 'loading' && view.entries.length === 0) return 'Searching…';
    if (view.status === 'ready' && !view.entries.some((entry) => entry.kind === 'item')) return view.query.trim() === '' ? 'Type a title to find a note.' : 'No note has that title.';
    return '';
  });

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
      if (editor === null || editor.isDestroyed) return;
      editor.setEditable(editable, false);
      // Ink blocks read editability for `touch-action` and the drawing hooks, and their node views are not rebuilt when it changes.
      untracked(() => this.ink()?.registry.refreshAll());
    });
    // The editing surface is the combobox: it names the popup and the highlighted option while the popup is open.
    effect(() => {
      const editor = this.editor();
      const activeId = this.pickerActiveId();
      const open = this.picker() !== null;
      if (editor === null || editor.isDestroyed) return;
      const dom = editor.view.dom;
      dom.setAttribute('aria-haspopup', 'listbox');
      dom.setAttribute('aria-expanded', String(open));
      if (open) dom.setAttribute('aria-controls', PICKER_LIST_ID);
      else dom.removeAttribute('aria-controls');
      if (activeId !== null) dom.setAttribute('aria-activedescendant', activeId);
      else dom.removeAttribute('aria-activedescendant');
    });
    // The popup is placed in viewport coordinates, so it follows the caret when anything scrolls.
    effect((onCleanup) => {
      if (this.picker() === null) return;
      const follow = (): void => this.reanchor();
      document.addEventListener('scroll', follow, true);
      window.addEventListener('resize', follow);
      onCleanup(() => {
        document.removeEventListener('scroll', follow, true);
        window.removeEventListener('resize', follow);
      });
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
    this.commandsView.set(null);
    this.session()?.destroy();
    this.session.set(null);
    this.doc?.destroy();
    this.doc = null;
    this.toolbarState.set(IDLE_TOOLBAR);
    this.stopInk();
    this.updateRequired.set(false);
    this.linkOpen.set(false);
    this.picker.set(null);
  }

  private build(session: SaveSphereDocSession, element: HTMLElement): void {
    const doc = this.doc;
    if (doc === null) return;
    ensureKatexStylesheet(document);
    // PD-162: duplicate block IDs left by concurrent splits are repaired when the note is opened, in a local-origin transaction with derived IDs.
    // A read-only (trashed) note is not touched: the Hub repairs its own copy when it opens the document.
    const compatibility = editorCompatibility(doc);
    this.updateRequired.set(!compatibility.writable);
    if (!this.readOnly() && compatibility.writable) repairDuplicateBlockIds(doc);
    const ink = compatibility.writable ? this.startInk(element) : null;
    const editor = new Editor({
      element,
      extensions: createSaveSphereExtensions({
        // A note of a newer schema may hold nodes this editor cannot build, and a bound editor would delete them: it gets an unbound, empty editor and the document is left as it was.
        ...(compatibility.writable ? { document: doc } : {}),
        // Ink blocks are writable from Pointer Events on the web and in Electron (the same code); a read-only, locked or incompatible note never starts a stroke because the blocks ask the editor whether it is editable.
        ...(ink !== null ? { inkAuthoring: { authoring: 'pointer' as const, toolState: ink.toolState, registry: ink.registry, onLimit: (event: InkLimitEvent & { continueInNewBlock: () => boolean }) => this.onInkLimit(event), onError: () => this.inkNotice.set({ message: 'That ink change could not be applied. Your note is unchanged.', continueInNewBlock: null }) } } : {}),
        wikilinkPicker: {
          searchItems: (query) => this.store.findItems(query, this.itemId()),
          createNote: async (title) => {
            const created = await this.store.createNote(title);
            return created === null ? null : { id: created.id, title: created.title === '' ? title : created.title };
          },
          onView: (view, anchor) => this.picker.set(view === null ? null : { view, anchor }),
        },
      }),
      editable: !this.readOnly() && compatibility.writable && session.writable(),
      editorProps: { attributes: { class: 'dude-prose', 'aria-label': 'Note body', 'aria-multiline': 'true' } },
    });
    const refresh = (): void => {
      this.toolbarState.set(readToolbarState(editor));
      this.readInk(editor);
    };
    editor.on('transaction', refresh);
    editor.on('selectionUpdate', refresh);
    this.commands = createEditorCommands(editor);
    this.commandsView.set(this.commands);
    this.editor.set(editor);
    refresh();
  }

  // ---- Wikilink popup ----------------------------------------------------------------------------------------------------------------------------------

  protected readonly pickerListId = PICKER_LIST_ID;

  protected pickerOptionId(index: number): string {
    return `savesphere-wikilink-option-${index}`;
  }

  /** A click on an entry: the editor keeps focus (the popup swallows mousedown) and inserts the link. */
  protected pickEntry(index: number): void {
    const editor = this.editor();
    if (editor !== null) wikilinkPickerControls(editor)?.choose(index);
  }

  protected hoverEntry(index: number): void {
    const editor = this.editor();
    if (editor !== null) wikilinkPickerControls(editor)?.hover(index);
  }

  /** Reads the caret's viewport position again (the page or an inner scroller moved). */
  private reanchor(): void {
    const editor = this.editor();
    const state = this.picker();
    if (editor === null || editor.isDestroyed || state === null) return;
    try {
      const box = editor.view.coordsAtPos(editor.state.selection.from);
      this.picker.set({ view: state.view, anchor: { left: box.left, top: box.top, bottom: box.bottom } });
    } catch {
      // no layout: keep the last position
    }
  }

  // ---- Toolbar -----------------------------------------------------------------------------------------------------------------------------------------

  protected press(view: ToolbarButtonView): void {
    if (!view.available || !this.editable() || this.commands === null) return;
    const done = view.item.run(this.commands);
    // A new ink block has no pointer history yet: the ink toolbar opens for it so the tools are at hand.
    if (done && view.item.id === 'ink-block') {
      this.inkFocus.set(true);
      const editor = this.editor();
      if (editor !== null) this.readInk(editor);
    }
  }

  // ---- Ink ---------------------------------------------------------------------------------------------------------------------------------------------

  /** One tool state (seeded from the stored preferences) and registry for this editor, and the pointer listener that says whether the last pointer went down in an ink block. */
  private startInk(element: HTMLElement): InkTools {
    const { toolState, dispose } = createInkToolState(this.inkSettings);
    const registry = new InkAuthoringRegistry();
    const onPointerDown = (event: Event): void => this.inkFocus.set((event.target as Element | null)?.closest('[data-ink-block]') != null);
    element.addEventListener('pointerdown', onPointerDown, true);
    this.disposeInk = () => {
      element.removeEventListener('pointerdown', onPointerDown, true);
      dispose();
    };
    const tools: InkTools = { toolState, registry };
    this.ink.set(tools);
    return tools;
  }

  private stopInk(): void {
    this.disposeInk?.();
    this.disposeInk = null;
    this.ink.set(null);
    this.inkFocus.set(false);
    this.inkSelected.set(false);
    this.inkBlockId.set(null);
    this.inkPaper.set('none');
    this.inkNotice.set(null);
  }

  /** The ink block the toolbar acts on: the one drawn in, else the selected one, else the one just before the caret while the ink toolbar is open. */
  private readInk(editor: Editor): void {
    const tools = this.ink();
    if (tools === null) return;
    const selected = editor.isActive(INK_BLOCK_NODE_NAME);
    this.inkSelected.set(selected);
    // The caret left the ink for text: the block last drawn in is no longer the target of undo and the lasso actions.
    if (!selected && !this.inkFocus()) tools.registry.setActive(null);
    let blockId: string | null = tools.registry.active()?.container.getAttribute('data-block-id') ?? null;
    if (blockId === null && selected) blockId = (editor.getAttributes(INK_BLOCK_NODE_NAME)[BLOCK_ID_ATTR] as string | null | undefined) ?? null;
    if (blockId === null && this.inkFocus()) {
      const before = editor.state.selection.$from.nodeBefore;
      if (before?.type.name === INK_BLOCK_NODE_NAME) blockId = (before.attrs[BLOCK_ID_ATTR] as string | null | undefined) ?? null;
    }
    let paper: InkPaper = 'none';
    if (blockId !== null) {
      editor.state.doc.descendants((node) => {
        if (node.type.name === INK_BLOCK_NODE_NAME && node.attrs[BLOCK_ID_ATTR] === blockId) {
          paper = node.attrs['paper'] as InkPaper;
          return false;
        }
        return true;
      });
    }
    this.inkBlockId.set(blockId);
    this.inkPaper.set(paper);
  }

  private onInkLimit(event: InkLimitEvent & { continueInNewBlock: () => boolean }): void {
    const blockFull = event.status.strokesRemaining <= 0;
    this.inkNotice.set({
      message: blockFull
        ? 'This ink block has reached its stroke limit. Continue in a new ink block to keep writing.'
        : 'This note has reached its ink size limit. Erase some ink to make room.',
      continueInNewBlock: blockFull ? event.continueInNewBlock : null,
    });
  }

  protected continueInkInNewBlock(): void {
    const notice = this.inkNotice();
    if (notice?.continueInNewBlock?.() === true) this.inkNotice.set(null);
  }

  protected dismissInkNotice(): void {
    this.inkNotice.set(null);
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
