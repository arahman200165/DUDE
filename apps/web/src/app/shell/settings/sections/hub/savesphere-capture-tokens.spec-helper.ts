import { TestBed } from '@angular/core/testing';
import type { IngestTokenInfo } from '@dude-devtools/contracts/hub';
import { vi } from 'vitest';
import { HUB_ADMIN } from '../../../../core/hub/hub-admin.token';
import { fakeHubAdmin, settle } from '../../../hub/fake-hub-admin.spec-helper';
import { SaveSphereCaptureTokensPanel } from './savesphere-capture-tokens-panel';

export const SECRET = `dit_${'A'.repeat(43)}`;
export const token = (over: Partial<IngestTokenInfo> = {}): IngestTokenInfo => ({
  id: 'tok1', label: 'Phone', prefix: 'dit_AAAA', scopes: ['ingest:capture'], state: 'active', createdAt: '2026-12-01T10:00:00.000Z', lastUsedAt: null, expiresAt: null, revokedAt: null, ...over,
});

export async function setupTokens(tokens: IngestTokenInfo[] = [token()]) {
  const admin = Object.assign(fakeHubAdmin(), {
    listIngestTokens: vi.fn(async () => ({ tokens })),
    createIngestToken: vi.fn(async (body: { label: string; scopes: string[] }) => ({ token: token({ id: 'new', label: body.label, scopes: body.scopes as IngestTokenInfo['scopes'] }), secret: SECRET })),
    revokeIngestTokenPreview: vi.fn(async (id: string) => ({ confirmToken: 'revoke-token', expiresAt: '2099-01-01T00:00:00Z', consequenceClass: ['secret-management'], summary: { action: 'ingest.token-revoke', id, label: 'Phone', prefix: 'dit_AAAA' } })),
    revokeIngestToken: vi.fn(async () => ({ ok: true as const })),
  });
  TestBed.configureTestingModule({ providers: [{ provide: HUB_ADMIN, useValue: admin }] });
  const fixture = TestBed.createComponent(SaveSphereCaptureTokensPanel);
  const el = fixture.nativeElement as HTMLElement;
  await settle(fixture);
  return { fixture, el, admin };
}

export const byId = (el: HTMLElement, id: string): HTMLElement | null => el.querySelector(`[data-testid="${id}"]`);

