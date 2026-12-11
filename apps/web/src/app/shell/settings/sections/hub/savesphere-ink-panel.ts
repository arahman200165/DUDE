import { Component, computed, inject } from '@angular/core';
import { INK_DEFAULT_TOOLS, decodeInkDefaultColour, decodeInkDefaultTool, decodeInkWidthIndex, type InkDefaultTool, type InkWidthIndex } from '@dude-devtools/persistence';
import { PEN_SWATCHES, WIDTH_LABELS } from '../../../../core/savesphere/savesphere-ink-palette';
import { SaveSphereInkSettings } from '../../../../core/savesphere/savesphere-ink-settings.service';

const TOOL_LABELS: Readonly<Record<InkDefaultTool, string>> = {
  pen: 'Pen',
  highlighter: 'Highlighter',
  eraser: 'Stroke eraser',
  'partial-eraser': 'Partial eraser',
  lasso: 'Lasso',
};

/**
 * Settings > SaveSphere > Ink (32-SS4, Milestone 970; PD-221, PD-235). "Draw with finger or mouse" is a per-device switch (`savesphere.ink:drawWithFingerOrMouse`, `device` scope, off by default, never
 * synced): without it ink is written with a pen only. The default tool, the default pen colour (`auto` follows the theme) and the stock width of the pen and the highlighter are environment preferences the
 * note editor starts from. It needs no owner session, so it sits outside the owner gate, like the Work device switch.
 */
@Component({
  selector: 'app-savesphere-ink-panel',
  template: `
    <section data-setting class="flex flex-col gap-2" data-testid="ink-settings" aria-labelledby="ink-settings-h">
      <h3 id="ink-settings-h" class="text-ui-sm font-semibold text-text">Ink</h3>
      <label class="flex items-start gap-2 text-ui text-text">
        <input type="checkbox" class="mt-0.5 accent-accent" data-testid="ink-finger-toggle" aria-describedby="ink-finger-hint" [checked]="ink.drawWithFingerOrMouse()" (change)="onFinger($event)" />
        <span>Draw with finger or mouse</span>
      </label>
      <p id="ink-finger-hint" class="pl-6 text-ui text-text-muted">By default ink is written with a pen and a finger or the mouse only scrolls. This applies to this device only and is never synced.</p>
      <div class="flex flex-wrap items-center gap-x-4 gap-y-1 text-ui text-text">
        <label class="flex items-center gap-1">
          <span>Default tool</span>
          <select class="dude-input" data-testid="ink-default-tool" (change)="onTool($event)">
            @for (tool of tools; track tool) {
              <option [value]="tool" [selected]="ink.defaultTool() === tool">{{ toolLabel(tool) }}</option>
            }
          </select>
        </label>
        <label class="flex items-center gap-1">
          <span>Default pen colour</span>
          <select class="dude-input" data-testid="ink-default-colour" (change)="onColour($event)">
            @for (colour of colours(); track colour.color) {
              <option [value]="colour.color" [selected]="ink.defaultColour() === colour.color">{{ colour.label }}</option>
            }
          </select>
        </label>
        <label class="flex items-center gap-1">
          <span>Pen width</span>
          <select class="dude-input" data-testid="ink-pen-width" (change)="onPenWidth($event)">
            @for (label of widthLabels; track label; let index = $index) {
              <option [value]="index" [selected]="ink.penWidthIndex() === index">{{ label }}</option>
            }
          </select>
        </label>
        <label class="flex items-center gap-1">
          <span>Highlighter width</span>
          <select class="dude-input" data-testid="ink-highlighter-width" (change)="onHighlighterWidth($event)">
            @for (label of widthLabels; track label; let index = $index) {
              <option [value]="index" [selected]="ink.highlighterWidthIndex() === index">{{ label }}</option>
            }
          </select>
        </label>
      </div>
      <p class="text-ui-sm text-text-muted">The defaults are what a note starts with. Auto follows the theme, so it stays readable in every theme.</p>
    </section>
  `,
})
export class SaveSphereInkPanel {
  protected readonly ink = inject(SaveSphereInkSettings);
  protected readonly tools = INK_DEFAULT_TOOLS;
  protected readonly widthLabels = WIDTH_LABELS;
  /** The pen swatches by name, plus a stored colour that is not one of them so the selection never silently changes. */
  protected readonly colours = computed(() => {
    const stored = this.ink.defaultColour();
    return PEN_SWATCHES.some((s) => s.color === stored) ? PEN_SWATCHES : [...PEN_SWATCHES, { color: stored, label: `Custom (${stored})` }];
  });

  protected toolLabel(tool: InkDefaultTool): string {
    return TOOL_LABELS[tool];
  }

  protected onFinger(event: Event): void {
    this.ink.drawWithFingerOrMouse.set((event.target as HTMLInputElement).checked);
  }

  protected onTool(event: Event): void {
    const tool = decodeInkDefaultTool((event.target as HTMLSelectElement).value);
    if (tool !== null) this.ink.defaultTool.set(tool);
  }

  protected onColour(event: Event): void {
    const colour = decodeInkDefaultColour((event.target as HTMLSelectElement).value);
    if (colour !== null) this.ink.defaultColour.set(colour);
  }

  protected onPenWidth(event: Event): void {
    const index = decodeInkWidthIndex(Number((event.target as HTMLSelectElement).value));
    if (index !== null) this.ink.penWidthIndex.set(index as InkWidthIndex);
  }

  protected onHighlighterWidth(event: Event): void {
    const index = decodeInkWidthIndex(Number((event.target as HTMLSelectElement).value));
    if (index !== null) this.ink.highlighterWidthIndex.set(index as InkWidthIndex);
  }
}
