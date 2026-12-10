import { TestBed } from '@angular/core/testing';
import type { ComponentFixture } from '@angular/core/testing';
import type { MailSettingsResponse, MailWorkerDeployRequest, MailWorkerDeployResponse } from '@dude-devtools/contracts/hub';
import { vi } from 'vitest';
import { HUB_ADMIN } from '../../../../core/hub/hub-admin.token';
import { fakeHubAdmin, settle } from '../../../hub/fake-hub-admin.spec-helper';
import { SaveSphereMailSetupPanel } from './savesphere-mail-setup-panel';

export const byId = (el: HTMLElement, id: string): HTMLElement | null => el.querySelector(`[data-testid="${id}"]`);
export const allById = (el: HTMLElement, id: string): HTMLElement[] => Array.from(el.querySelectorAll(`[data-testid="${id}"]`));

/** A Cloudflare API token as the Hub's pattern accepts it. The spec scans for this exact string. */
export const API_TOKEN = `cf_${'Zq9'.repeat(12)}`;

export const mailSettings = (over: Partial<MailSettingsResponse> = {}): MailSettingsResponse => ({
  allowlistSize: 2, accepted: 5, duplicates: 2,
  dropped: { unauthenticated: 1, 'sender-not-allowed': 3, unparseable: 1, 'too-large': 0, 'no-sender': 0 },
  unparseable: 1, lastReceivedAt: '2026-12-01T10:00:00.000Z', lastAcceptedAt: '2026-12-01T09:00:00.000Z', ...over,
});

export const deployed = (over: Partial<MailWorkerDeployResponse> = {}): MailWorkerDeployResponse => ({
  result: 'deployed', steps: ['zone', 'email-routing', 'worker', 'secret', 'rule'].map((step) => ({ step, outcome: step === 'worker' ? 'created' : 'ok' })) as MailWorkerDeployResponse['steps'], rotated: false, ...over,
});

export function provideMailAdmin(extra: Record<string, unknown> = {}) {
  const admin = Object.assign(fakeHubAdmin(), {
    getMailSettings: vi.fn(async () => mailSettings()),
    getMailAllowlist: vi.fn(async () => ({ entries: ['@example.org', 'alice@example.com'], updatedAt: null })),
    setMailAllowlist: vi.fn(async (entries: readonly string[]) => ({ entries: [...entries], updatedAt: '2026-12-01T10:00:00.000Z' })),
    deployMailWorker: vi.fn(async (_body: MailWorkerDeployRequest) => deployed()),
    ...extra,
  });
  TestBed.configureTestingModule({ providers: [{ provide: HUB_ADMIN, useValue: admin }] });
  return admin;
}

export function setInput(el: HTMLElement, id: string, value: string): void {
  const input = byId(el, id) as HTMLInputElement;
  input.value = value;
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

export async function setupMail(extra: Record<string, unknown> = {}) {
  const admin = provideMailAdmin(extra);
  const fixture = TestBed.createComponent(SaveSphereMailSetupPanel);
  const el = fixture.nativeElement as HTMLElement;
  await settle(fixture);
  return { fixture, el, admin };
}

export async function fillAndReview(fixture: ComponentFixture<SaveSphereMailSetupPanel>, el: HTMLElement, token: string = API_TOKEN, forward = ''): Promise<void> {
  setInput(el, 'mail-domain', 'Example.com');
  setInput(el, 'mail-hub-url', 'https://hub.example.com/');
  setInput(el, 'mail-forward-to', forward);
  setInput(el, 'mail-api-token', token);
  fixture.detectChanges();
  (byId(el, 'mail-review') as HTMLButtonElement).click();
  await settle(fixture);
}
