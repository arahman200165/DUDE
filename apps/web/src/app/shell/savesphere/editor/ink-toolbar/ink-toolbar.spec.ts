import { TestBed } from '@angular/core/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { InkAuthoringRegistry, InkToolState, type ConvertToTextEngine, type ConvertToTextPlan, type EditorCommands } from '@dude-devtools/savesphere-editor';
import { SaveSphereInkSettings } from '../../../../core/savesphere/savesphere-ink-settings.service';
import { createInkToolState } from '../ink-tool-state.factory';
import { SaveSphereInkToolbar } from './ink-toolbar';

const byTestId = (el: HTMLElement, id: string): HTMLElement | null => el.querySelector(`[data-testid="${id}"]`);

function mount(toolState: InkToolState, registry = new InkAuthoringRegistry(), extra: { surface?: HTMLElement; commands?: EditorCommands; blockId?: string } = {}) {
  const fixture = TestBed.createComponent(SaveSphereInkToolbar);
  fixture.componentRef.setInput('toolState', toolState);
  fixture.componentRef.setInput('registry', registry);
  if (extra.surface) fixture.componentRef.setInput('surface', extra.surface);
  if (extra.commands) fixture.componentRef.setInput('commands', extra.commands);
  if (extra.blockId) fixture.componentRef.setInput('blockId', extra.blockId);
  fixture.detectChanges();
  return { fixture, el: fixture.nativeElement as HTMLElement };
}

describe('SaveSphereInkToolbar (Milestone 970)', () => {
  beforeEach(() => {
    localStorage.clear();
    TestBed.resetTestingModule();
  });

  it('switching tools and widths writes the shared tool state, and the toggles are aria-pressed', () => {
    const toolState = new InkToolState();
    const { fixture, el } = mount(toolState);
    expect(byTestId(el, 'ink-tool-pen')!.getAttribute('aria-pressed')).toBe('true');
    byTestId(el, 'ink-tool-highlighter')!.click();
    fixture.detectChanges();
    expect(toolState.get().tool).toBe('highlighter');
    expect(byTestId(el, 'ink-tool-highlighter')!.getAttribute('aria-pressed')).toBe('true');
    byTestId(el, 'ink-width-2')!.click();
    expect(toolState.widthIndex('highlighter')).toBe(2);
    byTestId(el, 'ink-tool-eraser')!.click();
    fixture.detectChanges();
    expect(byTestId(el, 'ink-width-0')).toBeNull();
    byTestId(el, 'ink-snap')!.click();
    expect(toolState.get().shapeSnapping).toBe(false);
  });

  it('shows the contrast sentence for a pen colour that is hard to see on the block background, and not for auto', () => {
    const toolState = new InkToolState();
    const surface = document.createElement('div');
    surface.style.backgroundColor = 'rgb(255, 255, 255)';
    document.body.appendChild(surface);
    const { fixture, el } = mount(toolState, new InkAuthoringRegistry(), { surface });
    expect(byTestId(el, 'ink-contrast-warning')).toBeNull();
    byTestId(el, 'ink-colour-#ffffff')!.click();
    fixture.detectChanges();
    expect(toolState.get().pen.color).toBe('#ffffff');
    expect(byTestId(el, 'ink-contrast-warning')?.textContent).toContain('Low contrast');
    byTestId(el, 'ink-colour-auto')!.click();
    fixture.detectChanges();
    expect(byTestId(el, 'ink-contrast-warning')).toBeNull();
    surface.remove();
  });

  it('the lasso shows its selection actions, with Convert to text disabled and explained while nothing is selected', () => {
    const toolState = new InkToolState();
    toolState.setTool('lasso');
    const { el } = mount(toolState);
    const convert = byTestId(el, 'ink-convert')!;
    expect(convert.getAttribute('aria-disabled')).toBe('true');
    expect(convert.getAttribute('title')).toBe('Draw or select in an ink block first.');
    expect(el.querySelector('#ink-convert-hint')?.textContent).toContain('Draw or select');
    expect(byTestId(el, 'ink-delete')!.getAttribute('aria-disabled')).toBe('true');
  });

  describe('Convert to text', () => {
    const plan = (over: Partial<ConvertToTextPlan>): ConvertToTextPlan => ({ available: false, reason: 'not-recognized', message: 'm', text: '', lineIndexes: [], strokeIds: ['s1'], waitable: false, ...over });
    function lassoMount(registry: Partial<Record<'convertToTextPlan' | 'convertSelectionToText', unknown>>, engine: ConvertToTextEngine) {
      const toolState = new InkToolState();
      toolState.setTool('lasso');
      const stub = Object.assign(new InkAuthoringRegistry(), registry) as InkAuthoringRegistry;
      const fixture = TestBed.createComponent(SaveSphereInkToolbar);
      fixture.componentRef.setInput('toolState', toolState);
      fixture.componentRef.setInput('registry', stub);
      fixture.componentRef.setInput('convertEngine', engine);
      const requested = vi.fn();
      fixture.componentInstance.recognitionRequested.subscribe(requested);
      fixture.detectChanges();
      return { fixture, el: fixture.nativeElement as HTMLElement, stub, requested };
    }

    it('is enabled, with the preview sentence, once the selection is recognized, and a click converts', () => {
      const convertSelectionToText = vi.fn(() => ({ ok: true }));
      const { el } = lassoMount({ convertToTextPlan: () => plan({ available: true, reason: null, text: 'hi', message: 'Replace the selected strokes.' }), convertSelectionToText }, 'ready');
      const convert = byTestId(el, 'ink-convert')!;
      expect(convert.getAttribute('aria-disabled')).toBeNull();
      expect(convert.getAttribute('title')).toBe('Replace the selected strokes.');
      convert.click();
      expect(convertSelectionToText).toHaveBeenCalledWith('ready');
    });

    it('explains an unavailable recognizer and does nothing on click', () => {
      const convertSelectionToText = vi.fn();
      const { el, requested } = lassoMount({ convertToTextPlan: () => plan({ message: 'No recognizer available on this device. Your Hub will recognize it.' }), convertSelectionToText }, 'none');
      const convert = byTestId(el, 'ink-convert')!;
      expect(convert.getAttribute('aria-disabled')).toBe('true');
      expect(convert.getAttribute('title')).toContain('Your Hub will recognize it');
      convert.click();
      expect(convertSelectionToText).not.toHaveBeenCalled();
      expect(requested).not.toHaveBeenCalled();
    });

    it('asks for recognition when it has not run yet, waits, and converts when the text arrives', () => {
      let current = plan({ waitable: true, message: 'Recognition has not run yet.' });
      const convertSelectionToText = vi.fn(() => ({ ok: true }));
      const { fixture, el, stub, requested } = lassoMount({ convertToTextPlan: () => current, convertSelectionToText }, 'ready');
      const convert = byTestId(el, 'ink-convert')!;
      expect(convert.getAttribute('aria-disabled')).toBeNull();
      convert.click();
      fixture.detectChanges();
      expect(requested).toHaveBeenCalledTimes(1);
      expect(convert.getAttribute('aria-disabled')).toBe('true');
      expect(convert.getAttribute('title')).toContain('Recognizing');
      expect(convertSelectionToText).not.toHaveBeenCalled();
      // The scheduler wrote the record: the registry emits, the plan is available, the waiting toolbar converts once.
      current = plan({ available: true, reason: null, text: 'hello' });
      stub.emit();
      fixture.detectChanges();
      expect(convertSelectionToText).toHaveBeenCalledTimes(1);
      expect(byTestId(el, 'ink-convert')!.getAttribute('title')).not.toContain('Recognizing');
    });

    it('stops waiting when the selection goes away', () => {
      let current = plan({ waitable: true });
      const convertSelectionToText = vi.fn();
      const { fixture, el, stub } = lassoMount({ convertToTextPlan: () => current, convertSelectionToText }, 'ready');
      byTestId(el, 'ink-convert')!.click();
      fixture.detectChanges();
      current = plan({ reason: 'no-selection', message: 'Select strokes with the lasso first.' });
      stub.emit();
      fixture.detectChanges();
      current = plan({ available: true, reason: null });
      stub.emit();
      fixture.detectChanges();
      expect(convertSelectionToText).not.toHaveBeenCalled();
    });
  });

  it('the paper selector goes through the editor command for the block it acts on', () => {
    const setInkBlockPaper = vi.fn(() => true);
    const { fixture, el } = mount(new InkToolState(), new InkAuthoringRegistry(), { commands: { setInkBlockPaper } as unknown as EditorCommands, blockId: 'b1' });
    const select = byTestId(el, 'ink-paper') as HTMLSelectElement;
    select.value = 'grid';
    select.dispatchEvent(new Event('change'));
    fixture.detectChanges();
    expect(setInkBlockPaper).toHaveBeenCalledWith('grid', 'b1');
  });

  it('the finger toggle persists per device and seeds the next editor', () => {
    const settings = TestBed.inject(SaveSphereInkSettings);
    const first = createInkToolState(settings);
    expect(first.toolState.get().drawWithFingerOrMouse).toBe(false);
    const { fixture, el } = mount(first.toolState);
    byTestId(el, 'ink-finger')!.click();
    fixture.detectChanges();
    expect(byTestId(el, 'ink-finger')!.getAttribute('aria-pressed')).toBe('true');
    expect(settings.drawWithFingerOrMouse()).toBe(true);
    TestBed.tick();
    expect(localStorage.getItem('dude-devtools:v1:savesphere.ink:drawWithFingerOrMouse')).toBe('true');
    first.dispose();
    expect(createInkToolState(settings).toolState.get().drawWithFingerOrMouse).toBe(true);
  });

  it('seeds the tool, colour and widths from the stored defaults', () => {
    const settings = TestBed.inject(SaveSphereInkSettings);
    settings.defaultTool.set('highlighter');
    settings.defaultColour.set('#1976d2');
    settings.penWidthIndex.set(2);
    settings.highlighterWidthIndex.set(0);
    const { toolState } = createInkToolState(settings);
    expect(toolState.get().tool).toBe('highlighter');
    expect(toolState.get().pen.color).toBe('#1976d2');
    expect(toolState.widthIndex('pen')).toBe(2);
    expect(toolState.widthIndex('highlighter')).toBe(0);
  });
});
