import { TestBed } from '@angular/core/testing';
import { describe, expect, it } from 'vitest';
import { textSegments } from '../../../core/savesphere/savesphere-search';
import { SaveSphereHighlight } from './savesphere-highlight';

describe('SaveSphereHighlight', () => {
  it('draws the text exactly (no added spaces) with marks only around matched runs, and never parses markup', () => {
    const text = 'x <img src=x onerror=alert(1)> y  z';
    const fixture = TestBed.createComponent(SaveSphereHighlight);
    fixture.componentRef.setInput('segments', textSegments(text, [{ start: 2, end: 30 }, { start: 33, end: 34 }]));
    fixture.detectChanges();
    const host = fixture.nativeElement as HTMLElement;
    expect(host.textContent).toBe(text);
    expect(host.querySelectorAll('mark').length).toBe(2);
    expect(host.querySelector('img')).toBeNull();
    expect(host.querySelector('mark')?.textContent).toBe('<img src=x onerror=alert(1)>');
  });
});
