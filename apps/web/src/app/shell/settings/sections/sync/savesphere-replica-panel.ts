import { Component, OnDestroy, computed, inject } from '@angular/core';
import { SaveSphereReplicaService } from '../../../../core/savesphere/savesphere-replica.service';
import type { ReplicaTone } from '../../../../core/savesphere/savesphere-replica-settings';
import { Disclosure } from '../../../../shared/components/disclosure/disclosure';
import { StatusGlyph, type StatusGlyphKind } from '../../../../shared/components/status-glyph/status-glyph';

const TONE_CLASS: Readonly<Record<ReplicaTone, string>> = {
  ok: 'border-success text-success',
  busy: 'border-border text-text',
  warn: 'border-warning text-warning',
  error: 'border-error text-error',
  off: 'border-border text-text-muted',
};

const GLYPHS: Readonly<Record<ReplicaTone, StatusGlyphKind>> = { ok: 'success', busy: 'busy', warn: 'warning', error: 'error', off: 'idle' };

/**
 * Settings > Sync > SaveSphere on a desktop (Milestone 878, chunk B2; PD-171, PD-174). It replaces the plain category switch because turning SaveSphere on is not one
 * click: the owner sees a first-sync preview (counts, note text, attachments, what fits, "the vault is never copied"), picks a budget and confirms, and only then
 * does anything download. Afterwards it shows the copy's state (last sync, waiting uploads, conflicts, offline), Sync now, the budget, Turn off (keeps the local
 * copy) and Delete local copy (two steps; a third names unsent edits). Results go to a polite live region and failures to an alert. All state is
 * `SaveSphereReplicaService`; this is the template only.
 */
@Component({
  selector: 'app-savesphere-replica-panel',
  imports: [Disclosure, StatusGlyph],
  template: `
    @let status = service.status();
    @let head = service.headline();
    @let flow = service.flow();
    <section class="flex flex-col gap-2 rounded-sm border border-border p-3" data-testid="savesphere-replica" aria-labelledby="savesphere-replica-title">
      <div class="flex flex-wrap items-center gap-2">
        <h3 id="savesphere-replica-title" class="text-ui font-semibold text-text">SaveSphere on this device</h3>
        <span class="inline-flex items-center gap-1 rounded-sm border px-1.5 text-ui-sm" [class]="toneClass(head.tone)" data-testid="savesphere-replica-state">
          <app-status-glyph [kind]="glyph(head.tone)" />{{ head.label }}
        </span>
        <span class="rounded-sm border border-warning px-1 text-ui-sm text-warning">Sensitive</span>
      </div>
      <p class="text-ui-sm text-text-muted">
        An offline copy of your notes, files and notebooks so you can read, search and edit without the Hub. Edits are saved here first and upload when the Hub is reachable.
        The vault is never copied. Off by default.
      </p>
      <p class="text-ui text-text" data-testid="savesphere-replica-detail">{{ head.detail }}</p>

      @if (service.error(); as message) {
        <p class="flex items-start gap-1.5 text-ui text-error" role="alert" data-testid="savesphere-replica-error"><app-status-glyph kind="error" />{{ message }}</p>
      }

      @let step = flow;
      @if (step.step === 'preview' || step.step === 'starting') {
        @let summary = service.summary();
        <div class="flex flex-col gap-2 rounded-sm border border-border p-3" data-testid="savesphere-replica-preview">
          <h4 class="text-ui font-semibold text-text">First sync preview</h4>
          @if (summary; as s) {
            <dl class="grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 text-ui">
              @for (row of s.rows; track row.label) {
                <dt class="text-text-muted">{{ row.label }}</dt>
                <dd class="text-text">{{ row.value }}</dd>
              }
            </dl>
            <p class="text-ui" [class]="s.fit === 'required-over' ? 'text-error' : 'text-text'" data-testid="savesphere-replica-fit">{{ s.fitSentence }}</p>
            @for (note of s.notes; track note) { <p class="text-ui-sm text-text-muted">{{ note }}</p> }
          }
          <div class="flex flex-wrap items-end gap-2">
            <label class="flex flex-col gap-0.5 text-ui-sm text-text-muted">
              Storage budget (GiB)
              <input #budget type="text" inputmode="decimal" class="dude-input w-28" data-testid="savesphere-replica-budget-input" [value]="service.budgetDraft()" [disabled]="service.busy()" [attr.aria-invalid]="service.budgetError() !== null" [attr.aria-describedby]="service.budgetError() ? 'savesphere-preview-budget-error' : null" (input)="service.editBudget(budget.value)" />
            </label>
            <button type="button" class="rounded-sm border border-border px-2 py-0.5 text-ui text-text hover:bg-panel-elevated disabled:opacity-50" data-testid="savesphere-replica-budget-refresh" [disabled]="service.busy()" (click)="service.refreshPreview()">Update preview</button>
          </div>
          @if (service.budgetError(); as why) { <p id="savesphere-preview-budget-error" class="text-ui-sm text-error" role="alert">{{ why }}</p> }
          @if (step.step === 'preview' && !service.confirmable() && !service.busy() && service.budgetError() === null) {
            <p class="text-ui-sm text-text-muted" data-testid="savesphere-replica-stale">
              {{ step.budgetBytes !== step.preview.budgetBytes ? 'The budget changed: update the preview before you confirm.' : 'Confirm is available once the notes and metadata fit the budget.' }}
            </p>
          }
          <div class="flex flex-wrap items-center gap-2 border-t border-border pt-2">
            <button type="button" class="rounded-sm bg-accent px-3 py-0.5 text-ui text-on-accent disabled:opacity-50" data-testid="savesphere-replica-confirm" [disabled]="!service.confirmable()" (click)="service.confirm()">Confirm and start copying</button>
            <button type="button" class="rounded-sm border border-border px-2 py-0.5 text-ui text-text-muted hover:bg-panel-elevated disabled:opacity-50" data-testid="savesphere-replica-cancel" [disabled]="service.busy()" (click)="service.cancel()">Cancel</button>
          </div>
        </div>
      }
      @switch (flow.step) {
        @case ('idle') {
          @if (status !== null && status.phase === 'needs-confirm') {
            <div class="flex flex-wrap items-center gap-2">
              <button type="button" class="rounded-sm bg-accent px-3 py-0.5 text-ui text-on-accent disabled:opacity-50" data-testid="savesphere-replica-resume" [disabled]="service.busy()" (click)="service.startEnable()">Review and continue</button>
              <button type="button" class="rounded-sm border border-border px-2 py-0.5 text-ui text-text-muted hover:bg-panel-elevated disabled:opacity-50" data-testid="savesphere-replica-off" [disabled]="service.busy()" (click)="service.turnOff()">Turn off</button>
            </div>
          } @else if (status !== null && (status.phase === 'category-off' || status.phase === 'not-enabled')) {
            <div class="flex flex-wrap items-center gap-2">
              <button type="button" class="rounded-sm bg-accent px-3 py-0.5 text-ui text-on-accent disabled:opacity-50" data-testid="savesphere-replica-enable" [disabled]="service.busy()" (click)="service.startEnable()">Turn on and preview…</button>
              <span class="text-ui-sm text-text-muted">Shows what would be copied and asks for a storage budget. Nothing downloads until you confirm.</span>
            </div>
          } @else if (status !== null && status.enabled) {
            <dl class="grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 text-ui" data-testid="savesphere-replica-facts">
              @for (fact of service.facts(); track fact.label) {
                <dt class="text-text-muted">{{ fact.label }}</dt>
                <dd class="text-text">{{ fact.value }}</dd>
              }
            </dl>
            <div class="flex flex-wrap items-center gap-2">
              <button type="button" class="rounded-sm border border-accent px-2 py-0.5 text-ui text-accent hover:bg-panel-elevated disabled:opacity-50" data-testid="savesphere-replica-sync" [disabled]="service.busy()" (click)="service.syncNow()">Sync now</button>
              <button type="button" class="rounded-sm border border-border px-2 py-0.5 text-ui text-text-muted hover:bg-panel-elevated disabled:opacity-50" data-testid="savesphere-replica-off" [disabled]="service.busy()" (click)="service.turnOff()">Turn off, keep local copy</button>
            </div>
            @if (status.confirmed) {
              <div class="flex flex-wrap items-end gap-2" data-testid="savesphere-replica-budget">
                <label class="flex flex-col gap-0.5 text-ui-sm text-text-muted">
                  Storage budget (GiB)
                  <input #budget type="text" inputmode="decimal" class="dude-input w-28" [value]="budgetValue()" [attr.aria-invalid]="service.budgetError() !== null" [attr.aria-describedby]="service.budgetError() ? 'savesphere-budget-error' : null" />
                </label>
                <button type="button" class="rounded-sm border border-border px-2 py-0.5 text-ui text-text hover:bg-panel-elevated disabled:opacity-50" data-testid="savesphere-replica-budget-apply" [disabled]="service.busy()" (click)="service.applyBudget(budget.value)">Change budget</button>
              </div>
              @if (service.budgetError(); as why) { <p id="savesphere-budget-error" class="text-ui-sm text-error" role="alert">{{ why }}</p> }
              <p class="text-ui-sm text-text-muted">
                Notes, metadata and documents are never removed to save space; attachments fill what is left, least recently used and unpinned ones going first.
              </p>
            }
          }
          @if (service.hasCopy() || status?.phase === 'unavailable') {
            <div class="border-t border-border pt-2">
              <button type="button" class="rounded-sm border border-error px-2 py-0.5 text-ui text-error hover:bg-panel-elevated disabled:opacity-50" data-testid="savesphere-replica-delete" [disabled]="service.busy()" (click)="service.askWipe()">Delete local copy…</button>
            </div>
          }
        }
        @case ('preparing') {
          <p class="text-ui text-text-muted" role="status">Asking your Hub what a first sync would copy…</p>
        }
        @case ('wipe-confirm') {
          <div class="flex flex-col gap-2 rounded-sm border border-error p-3" role="alertdialog" aria-labelledby="savesphere-wipe-title" data-testid="savesphere-wipe-confirm">
            <h4 id="savesphere-wipe-title" class="text-ui font-semibold text-error">Delete the local SaveSphere copy?</h4>
            <p class="text-ui text-text">
              This removes the offline copy of your notes, files and search index from this device. Nothing on your Hub is deleted, and you can copy it again later by turning SaveSphere on.
            </p>
            @if (flow.unsent > 0) {
              <p class="text-ui text-warning">{{ flow.unsent }} change{{ flow.unsent === 1 ? '' : 's' }} on this device {{ flow.unsent === 1 ? 'has' : 'have' }} not reached the Hub. If you continue, you will be asked once more before they are discarded.</p>
            }
            <div class="flex flex-wrap items-center gap-2">
              <button type="button" class="rounded-sm border border-error px-3 py-0.5 text-ui text-error disabled:opacity-50" data-testid="savesphere-wipe-apply" [disabled]="service.busy()" (click)="service.confirmWipe()">Delete local copy</button>
              <button type="button" class="rounded-sm border border-border px-2 py-0.5 text-ui text-text-muted hover:bg-panel-elevated disabled:opacity-50" [disabled]="service.busy()" (click)="service.cancel()">Keep it</button>
            </div>
          </div>
        }
        @case ('wipe-discard-confirm') {
          <div class="flex flex-col gap-2 rounded-sm border border-error p-3" role="alertdialog" aria-labelledby="savesphere-discard-title" data-testid="savesphere-wipe-discard-confirm">
            <h4 id="savesphere-discard-title" class="text-ui font-semibold text-error">Discard unsent edits and delete?</h4>
            <p class="text-ui text-text">
              {{ flow.unsent }} change{{ flow.unsent === 1 ? '' : 's' }} on this device {{ flow.unsent === 1 ? 'has' : 'have' }} not been uploaded. Deleting the copy now loses {{ flow.unsent === 1 ? 'it' : 'them' }} for good. Connect to the Hub and use Sync now first to keep {{ flow.unsent === 1 ? 'it' : 'them' }}.
            </p>
            <div class="flex flex-wrap items-center gap-2">
              <button type="button" class="rounded-sm border border-error px-3 py-0.5 text-ui text-error disabled:opacity-50" data-testid="savesphere-wipe-discard-apply" [disabled]="service.busy()" (click)="service.confirmWipe()">Discard edits and delete</button>
              <button type="button" class="rounded-sm border border-border px-2 py-0.5 text-ui text-text-muted hover:bg-panel-elevated disabled:opacity-50" [disabled]="service.busy()" (click)="service.cancel()">Keep it</button>
            </div>
          </div>
        }
        @case ('wiping') {
          <p class="text-ui text-text-muted" role="status">Deleting the local copy…</p>
        }
      }

      <p class="sr-only" role="status" aria-live="polite" data-testid="savesphere-replica-live">{{ service.message() }}</p>
      @if (service.message(); as said) {
        <p class="text-ui-sm text-text-muted" aria-hidden="true" data-testid="savesphere-replica-message">{{ said }}</p>
      }
      <app-disclosure label="What this does">
        <ul class="list-disc pl-4 text-ui text-text">
          <li>Your Hub stays the source of truth; this device keeps a working copy and syncs edits both ways.</li>
          <li>Conflicting edits are never dropped: the other version becomes a conflict copy in Needs review.</li>
          <li>Turning it off stops syncing but keeps the copy, so you can still read it. Delete it here when you want the space back.</li>
          <li>Clearing this device’s data or leaving the Hub deletes the copy too.</li>
        </ul>
      </app-disclosure>
    </section>
  `,
})
export class SaveSphereReplicaPanel implements OnDestroy {
  protected readonly service = inject(SaveSphereReplicaService);

  protected readonly budgetValue = computed(() => {
    const status = this.service.status();
    return status?.budgetBytes == null ? '' : String(Math.round((status.budgetBytes / 1024 ** 3) * 1000) / 1000);
  });

  protected toneClass(tone: ReplicaTone): string { return TONE_CLASS[tone]; }
  protected glyph(tone: ReplicaTone): StatusGlyphKind {
    return GLYPHS[tone];
  }

  ngOnDestroy(): void { this.service.leave(); }
}
