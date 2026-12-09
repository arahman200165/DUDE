import { Component, inject, signal } from '@angular/core';
import { WORK_DEVICE_HINT, WORK_DEVICE_LABEL } from '../../../../core/savesphere/savesphere-work-device';
import { WorkDeviceService } from '../../../../core/savesphere/savesphere-work-device.service';

/**
 * Settings > SaveSphere > Work device (32-SS3, Milestone 908 part B; PD-193). A per-device switch (`__device__:workDevice`, `device` scope, off by default, never synced) that labels this device's captures
 * `work`, shows the employer-policy reminder before watched folders, the mirror or a work Microsoft connection are turned on, and reports the mode to the Hub in this device's sync state. It needs no owner
 * session: it only changes this device, so it sits outside the owner gate.
 */
@Component({
  selector: 'app-savesphere-work-device-panel',
  template: `
    <section data-setting class="flex flex-col gap-1" data-testid="work-device" aria-labelledby="work-device-h">
      <h3 id="work-device-h" class="text-ui-sm font-semibold text-text">Work device</h3>
      <label class="flex items-start gap-2 text-ui text-text">
        <input type="checkbox" class="mt-0.5 accent-accent" data-testid="work-device-toggle" aria-describedby="work-device-hint" [checked]="work.enabled()" (change)="onToggle($event)" />
        <span>{{ label }}</span>
      </label>
      <p id="work-device-hint" class="pl-6 text-ui text-text-muted" data-testid="work-device-hint">{{ hint }}</p>
      <p class="pl-6 text-ui-sm text-text-muted" role="status" aria-live="polite" data-testid="work-device-status">{{ status() }}</p>
    </section>
  `,
})
export class SaveSphereWorkDevicePanel {
  protected readonly work = inject(WorkDeviceService);
  protected readonly label = WORK_DEVICE_LABEL;
  protected readonly hint = WORK_DEVICE_HINT;
  protected readonly status = signal('');

  protected onToggle(event: Event): void {
    const on = (event.target as HTMLInputElement).checked;
    this.work.enabled.set(on);
    this.status.set(on ? 'On. Captures made on this device are labelled work from now on.' : 'Off. New captures on this device carry no work label.');
  }
}
