/**
 * Binding a `<textarea>` to a `Y.Text` body (a comment or a text box) without losing input (32-SS4, Milestone 978). Framework-free and DOM-free: the host passes what the textarea says.
 *
 * Two rules, both from the canvas spike. (1) **IME composition**: while a composition is open the textarea holds characters the browser has not committed; writing them to the shared text or
 * replacing the textarea's value from a remote update would drop them. So nothing is written while composing, a remote change is held, and at `compositionend` the final text is written
 * and the held change (if any) is reconciled in. (2) A remote change moves the caret by what changed around it, not to the end.
 */
export interface TextBindingOptions {
  /** The shared text now. */
  read(): string;
  /** Writes the textarea's text to the shared text (only the part that differs). */
  write(value: string): void;
}

export class TextBinding {
  private composingNow = false;
  private heldRemote = false;

  constructor(private readonly options: TextBindingOptions) {}

  get composing(): boolean {
    return this.composingNow;
  }

  compositionStart(): void {
    this.composingNow = true;
  }

  /** The composition committed `value`: write it, and say what the textarea should show when a remote change arrived meanwhile (else null). */
  compositionEnd(value: string): string | null {
    this.composingNow = false;
    this.options.write(value);
    if (!this.heldRemote) return null;
    this.heldRemote = false;
    const merged = this.options.read();
    return merged === value ? null : merged;
  }

  /** An `input` event. Not written while a composition is open (`isComposing` covers the browsers that report it on the event before `compositionstart` has been seen). */
  input(value: string, isComposing = false): void {
    if (this.composingNow || isComposing) return;
    this.options.write(value);
  }

  /** The shared text changed (a remote update, or an undo). Returns the value the textarea should now show, or null to leave it (it already matches, or a composition holds it back). */
  remote(current: string): string | null {
    if (this.composingNow) {
      this.heldRemote = true;
      return null;
    }
    const shared = this.options.read();
    return shared === current ? null : shared;
  }
}

/** Where the caret goes when `before` becomes `after`: kept relative to the text on each side of the change. */
export function adjustCaret(before: string, after: string, caret: number): number {
  let start = 0;
  while (start < before.length && start < after.length && before[start] === after[start]) start += 1;
  if (caret <= start) return Math.min(caret, after.length);
  let end = 0;
  while (end < before.length - start && end < after.length - start && before[before.length - 1 - end] === after[after.length - 1 - end]) end += 1;
  if (caret >= before.length - end) return after.length - (before.length - caret);
  return start;
}
