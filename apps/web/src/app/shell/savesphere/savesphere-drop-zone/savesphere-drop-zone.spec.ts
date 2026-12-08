import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { describe, expect, it, vi } from 'vitest';
import type { CaptureSubmitter } from '../../../core/savesphere/savesphere-capture';
import { CAPTURE_SUBMITTER } from '../../../core/savesphere/savesphere-capture-submitter';
import { SAVESPHERE } from '../../../core/savesphere/savesphere.token';
import { createFakeSaveSpherePort } from '../../../core/savesphere/testing/fake-savesphere-port';
import { SaveSphereDropZone } from './savesphere-drop-zone';

const flush = async (fixture: { detectChanges(): void; whenStable(): Promise<void> }): Promise<void> => {
  for (let i = 0; i < 4; i++) {
    await fixture.whenStable();
    fixture.detectChanges();
  }
};

async function render(overrides: Parameters<typeof createFakeSaveSpherePort>[0] = {}) {
  TestBed.resetTestingModule();
  const submitter = { submit: vi.fn<CaptureSubmitter['submit']>(async (draft) => ({ itemId: 'i1', key: draft.idempotencyKey, channel: 'drop', outcome: 'created', duplicate: false })) };
  TestBed.configureTestingModule({ providers: [provideRouter([]), { provide: SAVESPHERE, useValue: createFakeSaveSpherePort(overrides) }, { provide: CAPTURE_SUBMITTER, useValue: submitter }] });
  const fixture = TestBed.createComponent(SaveSphereDropZone);
  fixture.detectChanges();
  const root = fixture.nativeElement as HTMLElement;
  return { fixture, root, submitter };
}

const dragEvent = (type: string, data: { types: string[]; files?: File[]; uri?: string; text?: string }, target: EventTarget = document.body): DragEvent => {
  const event = new Event(type, { bubbles: true, cancelable: true }) as DragEvent;
  Object.defineProperty(event, 'dataTransfer', {
    value: {
      types: data.types, files: data.files ?? [], items: [], dropEffect: 'none',
      getData: (kind: string) => (kind === 'text/uri-list' ? data.uri ?? '' : kind === 'text/plain' ? data.text ?? '' : ''),
    },
  });
  target.dispatchEvent(event);
  return event;
};

describe('SaveSphereDropZone (Milestone 899, part B)', () => {
  it('shows an overlay while files are dragged over the window and takes the drop', async () => {
    const { fixture, root } = await render();
    const over = dragEvent('dragenter', { types: ['Files'] });
    dragEvent('dragover', { types: ['Files'] });
    await flush(fixture);
    expect(over.defaultPrevented).toBe(false);
    expect(root.querySelector('[data-testid="savesphere-drop-overlay"]')).not.toBeNull();
    const over2 = dragEvent('dragover', { types: ['Files'] });
    expect(over2.defaultPrevented).toBe(true);
  });

  it('captures dropped files through the submitter on the drop channel and says the result', async () => {
    const { fixture, root, submitter } = await render();
    const file = new File(['x'], 'a.txt');
    dragEvent('dragenter', { types: ['Files'] });
    const drop = dragEvent('drop', { types: ['Files'], files: [file] });
    await flush(fixture);
    expect(drop.defaultPrevented).toBe(true);
    expect(submitter.submit).toHaveBeenCalledTimes(1);
    expect(submitter.submit.mock.calls[0]![0].channel).toBe('drop');
    expect(submitter.submit.mock.calls[0]![1]).toEqual([file]);
    expect(root.querySelector('[data-testid="savesphere-drop-overlay"]')).toBeNull();
    expect(root.querySelector('[data-testid="savesphere-drop-status"]')?.textContent).toContain('Saved 1 item to inbox.');
    expect(root.querySelector('[data-testid="savesphere-drop-status"]')?.getAttribute('aria-live')).toBe('polite');
  });

  it('captures a dropped link as a bookmark and dropped text as a note', async () => {
    const { fixture, submitter } = await render();
    dragEvent('drop', { types: ['text/uri-list', 'text/plain'], uri: 'https://a.test/x', text: 'https://a.test/x' });
    await flush(fixture);
    expect(submitter.submit.mock.calls[0]![0]).toMatchObject({ url: 'https://a.test/x' });
    dragEvent('drop', { types: ['text/plain'], text: 'plain words' });
    await flush(fixture);
    expect(submitter.submit.mock.calls[1]![0]).toMatchObject({ text: 'plain words' });
  });

  it('leaves text dragged into a text field to the field', async () => {
    const { submitter, fixture } = await render();
    const input = document.createElement('input');
    document.body.appendChild(input);
    const event = dragEvent('drop', { types: ['text/plain'], text: 'typed here' }, input);
    await flush(fixture);
    expect(event.defaultPrevented).toBe(false);
    expect(submitter.submit).not.toHaveBeenCalled();
    input.remove();
  });

  it('ignores drags it does not take and does nothing where there is no inbox', async () => {
    const other = await render();
    const html = dragEvent('drop', { types: ['text/html'] });
    expect(html.defaultPrevented).toBe(false);
    expect(other.submitter.submit).not.toHaveBeenCalled();
    const none = await render({ capabilities: { history: false, purge: false, markReviewed: false, vault: false, inbox: false } });
    const drop = dragEvent('drop', { types: ['Files'], files: [new File(['x'], 'a')] });
    expect(drop.defaultPrevented).toBe(false);
    expect(none.submitter.submit).not.toHaveBeenCalled();
  });
});
