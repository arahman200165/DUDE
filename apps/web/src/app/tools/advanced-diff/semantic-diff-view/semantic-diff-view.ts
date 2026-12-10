import { formatValue } from "@dude-devtools/tool-engine/tools/advanced-diff/semantic-diff-view/semantic-diff-view.embedded-engine";
import { Component, computed, input } from '@angular/core';
import { DataTable } from '../../../shared/components/data-table/data-table';
import { SimpleColumnsPipe } from '../../../shared/components/data-table/simple-columns.pipe';
import { TreeDiffResult } from "@dude-devtools/tool-engine/tools/advanced-diff/object-tree-diff";


/**
 * Renders a generic `TreeDiffResult` -- one renderer shared by all three semantic diff modes
 * (JSON/YAML/XML), which only differ in how the input was parsed, not in this diff shape.
 */
@Component({
  selector: 'app-semantic-diff-view',
  imports: [DataTable, SimpleColumnsPipe],
  templateUrl: './semantic-diff-view.html',
})
export class SemanticDiffView {
  readonly result = input.required<TreeDiffResult>();

  protected readonly columns = ['Path', 'Change', 'Old Value', 'New Value'] as const;

  protected readonly rows = computed(() =>
    this.result().entries.map((entry) => [entry.path, entry.op, formatValue(entry.oldValue), formatValue(entry.newValue)]),
  );
}
