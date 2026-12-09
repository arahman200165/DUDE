import { Component, input, model } from '@angular/core';
import {
  EMPLOYER_REMINDER_ACK_LABEL, EMPLOYER_REMINDER_TEXT, EMPLOYER_REMINDER_TITLE, type EmployerReminderFeature,
} from '../../../core/savesphere/savesphere-work-device';

let nextId = 0;

/**
 * The employer-policy reminder with its acknowledge step (32-SS3, Milestone 908 part B; PD-193). Shown by a panel in front of turning on watched folders, the mirror or a Graph connection
 * (`employerReminderRequired` decides whether to show it). It is only a reminder and a checkbox: `acknowledged` is two-way, nothing is stored, and the owning panel keeps its action disabled
 * until it is true. Fixed words only; the panel supplies the surrounding live region if it needs one.
 */
@Component({
  selector: 'app-employer-policy-reminder',
  template: `
    <div class="flex flex-col gap-1 rounded-sm border border-warning bg-panel p-2" role="group" [attr.aria-labelledby]="id + '-title'" data-testid="employer-reminder">
      <p [id]="id + '-title'" class="text-ui font-semibold text-text">{{ title }}</p>
      <p class="text-ui text-text-muted" data-testid="employer-reminder-text">{{ text() }}</p>
      <label class="flex items-start gap-2 text-ui text-text">
        <input type="checkbox" class="mt-0.5 accent-accent" data-testid="employer-reminder-ack" [checked]="acknowledged()" (change)="acknowledged.set($any($event.target).checked)" />
        <span>{{ ackLabel }}</span>
      </label>
    </div>
  `,
})
export class EmployerPolicyReminder {
  readonly feature = input.required<EmployerReminderFeature>();
  readonly acknowledged = model(false);

  protected readonly id = `employer-reminder-${nextId++}`;
  protected readonly title = EMPLOYER_REMINDER_TITLE;
  protected readonly ackLabel = EMPLOYER_REMINDER_ACK_LABEL;
  protected text(): string {
    return EMPLOYER_REMINDER_TEXT[this.feature()];
  }
}
