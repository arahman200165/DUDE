import { Component, input } from '@angular/core';
import type { TextSegment } from '../../../core/savesphere/savesphere-search';

/**
 * Draws text with its matched runs marked, from STRUCTURED segments (`textSegments` of `core/savesphere/savesphere-search.ts`): every run is a text node, so a
 * title or passage that looks like markup is only ever text. A marked run is a real `<mark>` (screen readers can announce it) that is also bold, so the match
 * is never shown by color alone; in forced colors the browser's own mark colors apply.
 */
@Component({
  selector: 'app-savesphere-highlight',
  template: `@for (segment of segments(); track $index) {@if (segment.mark) {<mark class="rounded-sm bg-warning/30 font-semibold text-text">{{ segment.text }}</mark>} @else {<span>{{ segment.text }}</span>}}`,
})
export class SaveSphereHighlight {
  readonly segments = input.required<readonly TextSegment[]>();
}
