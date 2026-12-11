import type { InkAuthoringController, InkAuthoringState } from './controller.js';
import type { ConvertToTextEngine, ConvertToTextPlan, ConvertToTextResult } from '../ink-convert.js';
import { planConvertToText } from '../ink-convert.js';

/**
 * The ink blocks of one editor, with the one the user last drew in as the "active" block. A toolbar has one set of buttons for all
 * blocks, so undo, redo and the lasso actions (recolour, delete, copy, paste) go to the active block. The controllers register
 * themselves (pass the registry in the `inkAuthoring` options) and set themselves active on a pointerdown that starts a gesture.
 */
export class InkAuthoringRegistry {
  private readonly controllers = new Set<InkAuthoringController>();
  private current: InkAuthoringController | null = null;
  private readonly listeners = new Set<() => void>();

  register(controller: InkAuthoringController): () => void {
    this.controllers.add(controller);
    return () => {
      this.controllers.delete(controller);
      if (this.current === controller) this.setActive(null);
    };
  }

  /** Re-evaluate every block's drawing capability (`touch-action` and the `data-ink-*` hooks): call it when the editor's editability changes. */
  refreshAll(): void {
    for (const controller of [...this.controllers]) controller.refresh();
  }

  /** The controller of the ink block with this block ID, or null. */
  find(blockId: string): InkAuthoringController | null {
    for (const controller of this.controllers) if (controller.blockId === blockId) return controller;
    return null;
  }

  /** The block the user last wrote in, or null. */
  active(): InkAuthoringController | null {
    return this.current;
  }

  setActive(controller: InkAuthoringController | null): void {
    if (this.current === controller) return;
    this.current = controller;
    this.emit();
  }

  /** Called by the active controller whenever its undo stacks or selection change, and when the active block changes. */
  emit(): void {
    for (const l of [...this.listeners]) l();
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** The active block's state (undo, redo, selection), or an empty state when there is none. */
  state(): InkAuthoringState {
    return this.current?.getState() ?? { canUndo: false, canRedo: false, selectionCount: 0, canPaste: false, active: false };
  }

  undo(): boolean {
    return this.current?.undo() ?? false;
  }
  redo(): boolean {
    return this.current?.redo() ?? false;
  }
  deleteSelection(): boolean {
    return this.current?.deleteSelection() ?? false;
  }
  recolourSelection(color: string): boolean {
    return this.current?.recolourSelection(color) ?? false;
  }
  copySelection(): number {
    return this.current?.copySelection() ?? 0;
  }
  pasteSelection(): number {
    return this.current?.pasteSelection() ?? 0;
  }
  /** Whether the active block's lasso selection can be converted to text, and why not (an empty plan without an active block). */
  convertToTextPlan(engine: ConvertToTextEngine = 'ready'): ConvertToTextPlan {
    return this.current?.convertToTextPlan(engine) ?? planConvertToText(null, null, [], engine);
  }
  /** Replace the active block's selected strokes by their recognized text in a paragraph after the block: one undo step. */
  convertSelectionToText(engine: ConvertToTextEngine = 'ready'): ConvertToTextResult {
    return this.current?.convertSelectionToText(engine) ?? { ok: false, reason: 'no-block', message: planConvertToText(null, null, [], engine).message };
  }
  clearSelection(): void {
    this.current?.clearSelection();
  }
}
