import { TestBed } from '@angular/core/testing';
import { describe, expect, it } from 'vitest';
import { SaveSphereBookmarkletPanel } from './savesphere-bookmarklet-panel';

describe('SaveSphereBookmarkletPanel', () => {
  it('renders a draggable javascript: link built from the current origin, with a copy button and no secret', () => {
    TestBed.resetTestingModule();
    const fixture = TestBed.createComponent(SaveSphereBookmarkletPanel);
    fixture.detectChanges();
    const root = fixture.nativeElement as HTMLElement;
    const link = root.querySelector('[data-testid="savesphere-bookmarklet-link"]') as HTMLAnchorElement;
    expect(link.getAttribute('draggable')).toBe('true');
    expect(link.getAttribute('href')).toMatch(/^javascript:\(function\(\)\{/);
    expect(link.getAttribute('href')).toContain(`${window.location.origin}/savesphere/capture?popup=1`);
    expect(link.getAttribute('href')).not.toMatch(/token|secret|bearer/i);
    expect(root.querySelector('app-copy-button')).not.toBeNull();
    const click = new MouseEvent('click', { cancelable: true, bubbles: true });
    link.dispatchEvent(click);
    expect(click.defaultPrevented).toBe(true);
  });
});
