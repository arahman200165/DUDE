import { Component, computed, input } from '@angular/core';
import { toneGlyph, type StateView } from '../../../../core/savesphere/savesphere-mail-connections';
import { StatusGlyph } from '../../../../shared/components/status-glyph/status-glyph';

/** A connection's state as glyph, colour AND word (32-SS3, Milestone 908 part B): the word is the meaning, the glyph and colour only repeat it. */
@Component({
  selector: 'app-savesphere-connection-state',
  imports: [StatusGlyph],
  template: `
    <span class="inline-flex items-center gap-1 font-semibold" data-testid="connection-state" [attr.data-tone]="state().tone"
      [class.text-success]="state().tone === 'ok'" [class.text-warning]="state().tone === 'wait'" [class.text-error]="state().tone === 'bad'" [class.text-text-muted]="state().tone === 'off'">
      <app-status-glyph [kind]="glyph()" />{{ state().label }}
    </span>
  `,
})
export class SaveSphereConnectionState {
  readonly state = input.required<StateView>();
  protected readonly glyph = computed(() => toneGlyph(this.state().tone));
}
