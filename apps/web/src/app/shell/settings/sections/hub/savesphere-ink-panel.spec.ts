import { TestBed } from '@angular/core/testing';
import { beforeEach, describe, expect, it } from 'vitest';
import { SaveSphereInkSettings } from '../../../../core/savesphere/savesphere-ink-settings.service';
import { SaveSphereInkPanel } from './savesphere-ink-panel';

const byId = (el: HTMLElement, id: string): HTMLElement | null => el.querySelector(`[data-testid="${id}"]`);

describe('Ink settings panel (Milestone 970; PD-221, PD-235)', () => {
  beforeEach(() => {
    localStorage.clear();
    TestBed.resetTestingModule();
  });

  it('starts at the documented defaults and writes nothing until a value changes', () => {
    const fixture = TestBed.createComponent(SaveSphereInkPanel);
    fixture.detectChanges();
    TestBed.tick();
    const el = fixture.nativeElement as HTMLElement;
    const ink = TestBed.inject(SaveSphereInkSettings);
    expect((byId(el, 'ink-finger-toggle') as HTMLInputElement).checked).toBe(false);
    expect([ink.defaultTool(), ink.defaultColour(), ink.penWidthIndex(), ink.highlighterWidthIndex()]).toEqual(['pen', 'auto', 1, 1]);
    expect(Object.keys(localStorage).filter((k) => k.includes('savesphere.ink'))).toEqual([]);
  });

  it('the finger toggle and the defaults are stored under their stable keys', () => {
    const fixture = TestBed.createComponent(SaveSphereInkPanel);
    fixture.detectChanges();
    const el = fixture.nativeElement as HTMLElement;
    const box = byId(el, 'ink-finger-toggle') as HTMLInputElement;
    box.checked = true;
    box.dispatchEvent(new Event('change'));
    const tool = byId(el, 'ink-default-tool') as HTMLSelectElement;
    tool.value = 'lasso';
    tool.dispatchEvent(new Event('change'));
    const colour = byId(el, 'ink-default-colour') as HTMLSelectElement;
    colour.value = '#d32f2f';
    colour.dispatchEvent(new Event('change'));
    const width = byId(el, 'ink-pen-width') as HTMLSelectElement;
    width.value = '2';
    width.dispatchEvent(new Event('change'));
    fixture.detectChanges();
    TestBed.tick();
    const ink = TestBed.inject(SaveSphereInkSettings);
    expect([ink.drawWithFingerOrMouse(), ink.defaultTool(), ink.defaultColour(), ink.penWidthIndex()]).toEqual([true, 'lasso', '#d32f2f', 2]);
    const keys = Object.keys(localStorage).filter((k) => k.includes('savesphere.ink')).map((k) => k.replace(/^.*?(savesphere\.ink)/, '$1')).sort();
    expect(keys).toEqual(['savesphere.ink:defaultColour', 'savesphere.ink:defaultTool', 'savesphere.ink:drawWithFingerOrMouse', 'savesphere.ink:penWidthIndex']);
  });
});
