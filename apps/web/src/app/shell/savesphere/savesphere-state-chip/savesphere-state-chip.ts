import { Component, computed, input } from '@angular/core';
import { saveStateView } from '../../../core/savesphere/savesphere-save-view';
import { StatusGlyph, type StatusGlyphKind } from '../../../shared/components/status-glyph/status-glyph';
import type { SaveStatus } from '@dude-devtools/savesphere/save-state';

const GLYPHS: Readonly<Record<'ok' | 'busy' | 'error', StatusGlyphKind>> = { ok: 'success', busy: 'busy', error: 'error' };
const TONES: Readonly<Record<'ok' | 'busy' | 'error', string>> = { ok: 'text-success', busy: 'text-busy', error: 'text-error' };

/**
 * The PD-164 save-state chip (one per thing that saves separately: the details and the body, each with its `scope` label): `pending upload`, `saved to Hub` or
 * `failed` (the web client has no `locally saved`). It is its own polite live region, so a change is announced; the text label is the accessible name and the glyph is decoration (color is never the only cue).
 */
@Component({
  selector: 'app-savesphere-state-chip',
  imports: [StatusGlyph],
  template: `
    <span
      role="status"
      aria-live="polite"
      aria-atomic="true"
      class="inline-flex items-center gap-1 rounded-sm border border-border px-1.5 py-0.5 text-ui-xs"
      [class]="tone()"
      data-testid="savesphere-save-state"
      [attr.data-state]="view().state"
    >
      <app-status-glyph [kind]="glyph()" />
      @if (scope(); as scope) {
        <span class="text-text-muted">{{ scope }}:</span>
      }
      <span>{{ view().label }}</span>
      @if (view().outstanding > 0) {
        <span class="text-text-muted">({{ view().outstanding }} waiting)</span>
      }
    </span>
  `,
})
export class SaveSphereStateChip {
  readonly status = input.required<SaveStatus>();
  /** What this chip is about when more than one is on screen ("Details", "Body"): read out with the state, so two chips are never ambiguous. */
  readonly scope = input<string | null>(null);
  protected readonly view = computed(() => saveStateView(this.status()));
  protected readonly glyph = computed(() => GLYPHS[this.view().tone]);
  protected readonly tone = computed(() => TONES[this.view().tone]);
}
