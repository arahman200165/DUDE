import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { describe, expect, it, vi } from 'vitest';
import { SaveSphereInboxStore } from '../../../core/savesphere/savesphere-inbox.store';
import { SaveSphereSidebarInboxLink } from './savesphere-sidebar-inbox-link';

function setup(available: boolean, total: number) {
  const refreshCount = vi.fn(async () => undefined);
  const store = { available, count: signal({ total }).asReadonly(), refreshCount };
  TestBed.configureTestingModule({ providers: [provideRouter([]), { provide: SaveSphereInboxStore, useValue: store }] });
  const fixture = TestBed.createComponent(SaveSphereSidebarInboxLink);
  fixture.detectChanges();
  return { fixture, refreshCount };
}

describe('SaveSphereSidebarInboxLink', () => {
  it('shows the Inbox link with its badge and reads the count once', () => {
    const { fixture, refreshCount } = setup(true, 120);
    const el = fixture.nativeElement as HTMLElement;
    expect(el.querySelector('[data-testid="sidebar-savesphere-inbox"]')?.getAttribute('href')).toBe('/savesphere/inbox');
    expect(el.querySelector('[data-testid="sidebar-inbox-badge"]')?.textContent?.trim()).toBe('99+');
    expect(refreshCount).toHaveBeenCalledTimes(1);
  });

  it('shows no badge for an empty inbox and nothing at all where the inbox is not available', () => {
    expect((setup(true, 0).fixture.nativeElement as HTMLElement).querySelector('[data-testid="sidebar-inbox-badge"]')).toBeNull();
    TestBed.resetTestingModule();
    const unavailable = setup(false, 0);
    expect((unavailable.fixture.nativeElement as HTMLElement).querySelector('[data-testid="sidebar-savesphere-inbox"]')).toBeNull();
    expect(unavailable.refreshCount).not.toHaveBeenCalled();
  });
});
