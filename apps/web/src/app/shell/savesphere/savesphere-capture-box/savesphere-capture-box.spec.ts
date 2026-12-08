import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { describe, expect, it, vi } from 'vitest';
import { CAPTURE_SUBMITTER } from '../../../core/savesphere/savesphere-capture-submitter';
import type { CaptureSubmitter } from '../../../core/savesphere/savesphere-capture';
import { SaveSphereError } from '../../../core/savesphere/savesphere.port';
import { SAVESPHERE } from '../../../core/savesphere/savesphere.token';
import { createFakeSaveSpherePort } from '../../../core/savesphere/testing/fake-savesphere-port';
import { SaveSphereCaptureBox } from './savesphere-capture-box';

const flush = async (fixture: { detectChanges(): void; whenStable(): Promise<void> }): Promise<void> => {
  for (let i = 0; i < 4; i++) {
    await fixture.whenStable();
    fixture.detectChanges();
  }
};

const receipt = (key: string) => ({ itemId: 'item1', key, channel: 'quick' as const, outcome: 'created' as const, duplicate: false });

async function render(submit: CaptureSubmitter['submit'] = async (draft) => receipt(draft.idempotencyKey), overrides: Parameters<typeof createFakeSaveSpherePort>[0] = {}) {
  TestBed.resetTestingModule();
  const submitter = { submit: vi.fn(submit) };
  TestBed.configureTestingModule({ providers: [provideRouter([]), { provide: SAVESPHERE, useValue: createFakeSaveSpherePort(overrides) }, { provide: CAPTURE_SUBMITTER, useValue: submitter }] });
  const fixture = TestBed.createComponent(SaveSphereCaptureBox);
  fixture.detectChanges();
  await flush(fixture);
  const root = fixture.nativeElement as HTMLElement;
  const area = root.querySelector('textarea') as HTMLTextAreaElement;
  const type = async (value: string): Promise<void> => {
    area.value = value;
    area.dispatchEvent(new Event('input'));
    await flush(fixture);
  };
  const key = async (init: KeyboardEventInit): Promise<KeyboardEvent> => {
    const event = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, ...init });
    area.dispatchEvent(event);
    await flush(fixture);
    return event;
  };
  const status = (): string => root.querySelector('[data-testid="savesphere-capture-status"]')?.textContent?.replace(/\s+/g, ' ').trim() ?? '';
  const save = (): HTMLButtonElement => root.querySelector('[data-testid="savesphere-capture-save"]') as HTMLButtonElement;
  return { fixture, root, area, submitter, type, key, status, save };
}

describe('app-capture-box', () => {
  it('has an accessible name, a polite status region and Save disabled until there is something to save', async () => {
    const { root, save, area } = await render();
    expect(root.querySelector('form')?.getAttribute('aria-label')).toBe('Capture to your SaveSphere inbox');
    expect(root.querySelector(`label[for="${area.id}"]`)).not.toBeNull();
    expect(root.querySelector('[role="status"]')?.getAttribute('aria-live')).toBe('polite');
    expect(save().disabled).toBe(true);
  });

  it('saves on Enter, says pending upload at once and then saved to Hub with a link, and empties the box', async () => {
    let finish: (() => void) | undefined;
    const { type, key, status, area, submitter } = await render(
      (draft) => new Promise((resolve) => { finish = () => resolve(receipt(draft.idempotencyKey)); }),
    );
    await type('buy milk');
    const event = await key({});
    expect(event.defaultPrevented).toBe(true);
    expect(submitter.submit).toHaveBeenCalledTimes(1);
    expect(submitter.submit.mock.calls[0]![0]).toMatchObject({ text: 'buy milk', channel: 'quick' });
    expect(status()).toContain('pending upload');
    finish?.();
    await key({ key: 'Shift' });
    expect(status()).toContain('saved to Hub');
    expect(status()).toContain('Saved to inbox.');
    expect(area.value).toBe('');
  });

  it('breaks the line on Shift+Enter and Ctrl+Enter without saving', async () => {
    const { type, key, area, submitter } = await render();
    await type('one');
    area.setSelectionRange(3, 3);
    await key({ shiftKey: true });
    expect(area.value).toBe('one\n');
    await key({ ctrlKey: true });
    expect(area.value).toBe('one\n\n');
    await key({ metaKey: true });
    expect(area.value).toBe('one\n\n\n');
    expect(submitter.submit).not.toHaveBeenCalled();
  });

  it('does not save while an input method is composing', async () => {
    const { type, key, submitter } = await render();
    await type('x');
    await key({ isComposing: true });
    expect(submitter.submit).not.toHaveBeenCalled();
  });

  it('shows that a pasted link will become a bookmark and sends it as a link', async () => {
    const { type, root, key, submitter } = await render();
    await type('https://example.com/article');
    expect(root.querySelector('[data-testid="savesphere-capture-detected"]')?.textContent).toContain('bookmark');
    await key({});
    expect(submitter.submit.mock.calls[0]![0]).toMatchObject({ url: 'https://example.com/article' });
    expect(submitter.submit.mock.calls[0]![0]).not.toHaveProperty('text');
  });

  it('keeps the content and the same idempotency key across a failure and its Retry, then uses a new key for the next capture', async () => {
    let fail = true;
    const { type, key, status, area, save, submitter } = await render(async (draft) => {
      if (fail) throw new SaveSphereError('unreachable', 'You are offline, so nothing was saved.');
      return receipt(draft.idempotencyKey);
    });
    await type('keep me');
    await key({});
    expect(status()).toContain('failed');
    expect(status()).toContain('You are offline');
    expect(status()).toContain('Your capture is still here.');
    expect(area.value).toBe('keep me');
    expect(save().textContent).toContain('Retry');
    fail = false;
    save().click();
    await key({ key: 'Shift' });
    const keys = submitter.submit.mock.calls.map((call) => call[0].idempotencyKey);
    expect(keys[0]).toBe(keys[1]);
    expect(status()).toContain('saved to Hub');
    await type('next one');
    await key({});
    expect(submitter.submit.mock.calls[2]![0].idempotencyKey).not.toBe(keys[0]);
  });

  it('uses a new key when the content changes after a failure', async () => {
    const { type, key, submitter } = await render(async () => { throw new SaveSphereError('unreachable', 'down'); });
    await type('first');
    await key({});
    await type('first, edited');
    await key({});
    const keys = submitter.submit.mock.calls.map((call) => call[0].idempotencyKey);
    expect(keys[0]).not.toBe(keys[1]);
  });

  it('adds a pasted file as a file item and a pasted text normally', async () => {
    const { area, fixture, root, key, submitter } = await render();
    const png = new File(['x'], 'shot.png', { type: 'image/png' });
    const paste = new Event('paste', { bubbles: true, cancelable: true }) as ClipboardEvent;
    Object.defineProperty(paste, 'clipboardData', { value: { files: [png], getData: () => '' } });
    area.dispatchEvent(paste);
    await flush(fixture);
    expect(paste.defaultPrevented).toBe(true);
    expect(root.querySelector('[data-testid="savesphere-capture-files"]')?.textContent).toContain('shot.png');
    await key({});
    expect(submitter.submit.mock.calls[0]![1]).toEqual([png]);

    const text = new Event('paste', { bubbles: true, cancelable: true }) as ClipboardEvent;
    Object.defineProperty(text, 'clipboardData', { value: { files: [png], getData: () => 'cell text' } });
    area.dispatchEvent(text);
    expect(text.defaultPrevented).toBe(false);
  });

  it('refuses an empty capture without calling the submitter', async () => {
    const { key, submitter, status } = await render();
    await key({});
    expect(submitter.submit).not.toHaveBeenCalled();
    expect(status()).toBe('Type something, paste a link or add a file to capture.');
  });
});
