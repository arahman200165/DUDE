import { ChangeDetectionStrategy, Component, ElementRef, computed, effect, inject, input, signal, untracked, viewChild } from '@angular/core';
import { DEFAULT_TOOL_SETTINGS, nextToolbarIndex } from '@dude-devtools/savesphere-editor';
import type { EditorCommands, InkAuthoringRegistry, InkToolName, InkToolSettings, InkToolState } from '@dude-devtools/savesphere-editor';
import type { InkPaper } from '@dude-devtools/savesphere-doc';
import { AppearanceService } from '../../../../core/appearance/appearance.service';
import {
  CONVERT_TO_TEXT_HINT, INK_TOOL_BUTTONS, PAPER_OPTIONS, WIDTH_DOT_PX, WIDTH_LABELS, inkContrastMessage, isBrushedTool, normalizeCssColor, swatchesFor, type InkSwatch,
} from './ink-toolbar-model';

/**
 * The ink toolbar of the SaveSphere note editor (32-SS4, Milestone 970; PD-221, PD-223). It writes the editor's shared `InkToolState` (tool, width, colour, snapping, the "Draw with finger or
 * mouse" toggle) and drives the block last drawn in through the `InkAuthoringRegistry` (undo, redo and the lasso actions); the paper goes through the editor command for the block. The
 * editor shell shows it only while the caret or the last pointer is in an ink block. A roving-focus toolbar like the formatting one: arrows, Home and End move between buttons, every
 * button has an accessible name, and nothing is carried by colour alone. The contrast sentence re-reads the ink block's computed background when the appearance revision changes.
 */
@Component({
  selector: 'app-savesphere-ink-toolbar',
  templateUrl: './ink-toolbar.html',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class SaveSphereInkToolbar {
  private readonly appearance = inject(AppearanceService);

  readonly toolState = input.required<InkToolState>();
  readonly registry = input.required<InkAuthoringRegistry>();
  readonly commands = input<EditorCommands | null>(null);
  readonly editable = input(true);
  /** The ink block the paper selector acts on (the one drawn in, selected or just inserted), and its paper. */
  readonly blockId = input<string | null>(null);
  readonly paper = input<InkPaper>('none');
  /** False while the target is an image's overlay: a picture has no paper. */
  readonly paperEnabled = input(true);
  /** The editing surface: where the background colour is read when no block has been drawn in yet. */
  readonly surface = input<HTMLElement | null>(null);

  private readonly toolbarEl = viewChild<ElementRef<HTMLElement>>('toolbar');

  protected readonly settings = signal<InkToolSettings>(DEFAULT_TOOL_SETTINGS);
  protected readonly inkState = signal({ canUndo: false, canRedo: false, selectionCount: 0, canPaste: false, active: false });
  protected readonly activeStop = signal('tool:pen');

  protected readonly tools = INK_TOOL_BUTTONS;
  protected readonly papers = PAPER_OPTIONS;
  protected readonly widthLabels = WIDTH_LABELS;
  protected readonly widthDots = WIDTH_DOT_PX;
  protected readonly convertHint = CONVERT_TO_TEXT_HINT;

  protected readonly tool = computed<InkToolName>(() => this.settings().tool);
  protected readonly brushed = computed(() => isBrushedTool(this.tool()));
  protected readonly lasso = computed(() => this.tool() === 'lasso');
  protected readonly swatches = computed<readonly InkSwatch[]>(() => swatchesFor(this.tool()));
  /** The colour the swatches show as chosen: the brush colour of a drawing tool. */
  protected readonly chosenColour = computed(() => {
    const s = this.settings();
    return s.tool === 'pen' ? s.pen.color : s.tool === 'highlighter' ? s.highlighter.color : null;
  });
  protected readonly widthIndex = computed(() => {
    const s = this.settings();
    const tool = s.tool;
    if (tool !== 'pen' && tool !== 'highlighter') return -1;
    // The stock widths are three per brush; a free size (not offered here) shows no button as chosen.
    return this.toolState().widthIndex(tool);
  });

  /** The computed background colour of the ink block drawn in (or the editing surface), re-read when the theme, palette or contrast changes. */
  protected readonly background = computed(() => {
    this.appearance.revision();
    this.settings();
    this.inkState();
    const el = this.registry().active()?.container ?? this.surface();
    if (el === null || el === undefined) return '';
    return normalizeCssColor(getComputedStyle(el).backgroundColor, el.ownerDocument);
  });
  protected readonly contrastMessage = computed(() => {
    const colour = this.chosenColour();
    return colour === null ? null : inkContrastMessage(this.tool(), colour, this.background());
  });

  constructor() {
    effect((onCleanup) => {
      const state = this.toolState();
      this.settings.set(state.get());
      onCleanup(state.subscribe((next) => this.settings.set(next)));
    });
    effect((onCleanup) => {
      const registry = this.registry();
      const sync = (): void => this.inkState.set(registry.state());
      sync();
      onCleanup(registry.subscribe(sync));
    });
    // A tool change can remove the focused button (a swatch or a lasso action), so the one tab stop goes back to the tool row.
    effect(() => {
      const tool = this.tool();
      untracked(() => this.activeStop.set(`tool:${tool}`));
    });
  }

  protected stop(id: string): number {
    return this.activeStop() === id ? 0 : -1;
  }

  protected onKeydown(event: KeyboardEvent): void {
    const toolbar = this.toolbarEl()?.nativeElement;
    if (toolbar === undefined) return;
    const buttons = [...toolbar.querySelectorAll<HTMLButtonElement>('button[data-ink-button]')];
    const from = buttons.indexOf(event.target as HTMLButtonElement);
    if (from < 0) return;
    const next = nextToolbarIndex(event.key, from, buttons.length);
    if (next === null) return;
    event.preventDefault();
    buttons[next]?.focus();
  }

  protected selectTool(tool: InkToolName): void {
    if (this.editable()) this.toolState().setTool(tool);
  }

  protected setWidth(index: 0 | 1 | 2): void {
    const tool = this.tool();
    if (this.editable() && (tool === 'pen' || tool === 'highlighter')) this.toolState().setWidthIndex(tool, index);
  }

  /** A swatch picks the colour of the pen or highlighter, or recolours the lasso selection. */
  protected chooseColour(swatch: InkSwatch): void {
    if (!this.editable()) return;
    const tool = this.tool();
    if (tool === 'lasso') {
      this.registry().recolourSelection(swatch.color);
    } else if (tool === 'pen' || tool === 'highlighter') {
      this.toolState().setColor(tool, swatch.color);
    }
  }

  protected undo(): void {
    if (this.editable()) this.registry().undo();
  }
  protected redo(): void {
    if (this.editable()) this.registry().redo();
  }
  protected deleteSelection(): void {
    if (this.editable()) this.registry().deleteSelection();
  }
  protected copySelection(): void {
    this.registry().copySelection();
  }
  protected pasteSelection(): void {
    if (this.editable()) this.registry().pasteSelection();
  }

  protected toggleSnapping(): void {
    this.toolState().setShapeSnapping(!this.settings().shapeSnapping);
  }

  protected toggleFinger(): void {
    this.toolState().setDrawWithFingerOrMouse(!this.settings().drawWithFingerOrMouse);
  }

  protected onPaper(event: Event): void {
    const paper = (event.target as HTMLSelectElement).value as InkPaper;
    if (!this.editable()) return;
    const blockId = this.blockId();
    if (blockId !== null) this.commands()?.setInkBlockPaper(paper, blockId);
  }
}
