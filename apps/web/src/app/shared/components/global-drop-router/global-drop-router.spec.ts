import { TestBed } from '@angular/core/testing';
import { Router } from '@angular/router';
import { PlatformService } from '../../../core/platform/platform.service';
import { QuickLauncherService } from '../../../core/platform/quick-launcher.service';
import { ToolRegistryService } from '../../../core/registry/tool-registry.service';
import { ToolLauncherService } from '../../../core/registry/tool-launcher.service';
import { FileDropHandoffService } from '../../../core/file-drop-detect/file-drop-handoff.service';
import { FileDropMatch } from "@dude-devtools/domain/core/file-drop-detect/file-drop-detectors.model";
import { GlobalDropRouter, confidentFileDropMatch } from './global-drop-router';
import { fakeElectronBridge } from '../../../core/platform/testing/fake-electron-bridge';

function match(toolId: string, score: number): FileDropMatch {
  return { toolId, title: toolId, score, reason: 'test' };
}

describe('GlobalDropRouter', () => {
  const originalDude = window.dude;
  afterEach(() => Object.defineProperty(window, 'dude', { value: originalDude, configurable: true }));
  it('opens only a dominant format match automatically', () => {
    expect(confidentFileDropMatch([match('json', 0.85), match('file-hash', 0.3)])?.toolId).toBe('json');
    expect(confidentFileDropMatch([match('image', 0.8), match('exif', 0.75)])).toBeNull();
    expect(confidentFileDropMatch([match('file-hash', 0.3)])).toBeNull();
    expect(confidentFileDropMatch([])).toBeNull();
  });

  it('prevents document navigation and hands a confidently matched file to its tool', async () => {
    const tool = { id: 'json', title: 'JSON', route: '/tools/json', category: 'data', desktopOpen: { extensions: ['.json'] } };
    const offer = vi.fn();
    const open = vi.fn();
    TestBed.configureTestingModule({ providers: [
      { provide: PlatformService, useValue: { isDesktop: () => true } },
      { provide: QuickLauncherService, useValue: { promote: vi.fn().mockResolvedValue(undefined) } },
      { provide: ToolRegistryService, useValue: { getAll: () => [tool], getById: (id: string) => id === 'json' ? tool : undefined } },
      { provide: ToolLauncherService, useValue: { open } },
      { provide: FileDropHandoffService, useValue: { offer } },
    ] });
    const fixture = TestBed.createComponent(GlobalDropRouter);
    const file = new File(['{"ok":true}'], 'sample.json', { type: 'application/json' });
    const event = new Event('drop', { bubbles: true, cancelable: true }) as DragEvent;
    Object.defineProperty(event, 'dataTransfer', { value: { types: ['Files'], files: [file] } });
    document.body.dispatchEvent(event);
    await fixture.whenStable();
    expect(event.defaultPrevented).toBe(true);
    expect(offer).toHaveBeenCalledWith('json', file);
    expect(open).toHaveBeenCalledWith(tool);
    fixture.destroy();
  });

  it('offers a choice for ambiguous files', async () => {
    const tools = [
      { id: 'file-hash', title: 'File Hash', route: '/tools/file-hash', category: 'security' },
      { id: 'file-base64', title: 'File Base64', route: '/tools/file-base64', category: 'encoding' },
    ];
    const offer = vi.fn();
    const open = vi.fn();
    TestBed.configureTestingModule({ providers: [
      { provide: PlatformService, useValue: { isDesktop: () => true } },
      { provide: QuickLauncherService, useValue: { promote: vi.fn().mockResolvedValue(undefined) } },
      { provide: ToolRegistryService, useValue: { getAll: () => tools, getById: (id: string) => tools.find((tool) => tool.id === id) } },
      { provide: ToolLauncherService, useValue: { open } },
      { provide: FileDropHandoffService, useValue: { offer } },
    ] });
    const fixture = TestBed.createComponent(GlobalDropRouter);
    const file = new File(['content'], 'unknown');
    const event = new Event('drop', { bubbles: true, cancelable: true }) as DragEvent;
    Object.defineProperty(event, 'dataTransfer', { value: { types: ['Files'], files: [file] } });
    document.body.dispatchEvent(event);
    await fixture.whenStable();
    fixture.detectChanges();
    expect(open).not.toHaveBeenCalled();
    expect(fixture.nativeElement.textContent).toContain('File Hash');
    const button = Array.from((fixture.nativeElement as HTMLElement).querySelectorAll('button')).find((item) => item.textContent?.includes('File Hash'))!;
    button.click();
    await fixture.whenStable();
    expect(offer).toHaveBeenCalledWith('file-hash', file);
    expect(open).toHaveBeenCalledWith(tools[0]);
    fixture.destroy();
  });

  it('sends an Explorer directory through the checked native path bridge', async () => {
    const enqueuePath = vi.fn().mockResolvedValue({ ok: true });
    Object.defineProperty(window, 'dude', { value: fakeElectronBridge({
      open: { ready: () => {}, pickFile: async () => ({ canceled: true }), onItem: () => () => {}, getPathForFile: () => 'C:\\Dropped', enqueuePath, reopen: async () => ({ ok: true }) },
    }), configurable: true });
    TestBed.configureTestingModule({ providers: [
      { provide: PlatformService, useValue: { isDesktop: () => true } },
      { provide: QuickLauncherService, useValue: { promote: vi.fn().mockResolvedValue(undefined) } },
    ] });
    const fixture = TestBed.createComponent(GlobalDropRouter);
    const file = new File([], 'Dropped');
    const event = new Event('drop', { bubbles: true, cancelable: true }) as DragEvent;
    Object.defineProperty(event, 'dataTransfer', { value: {
      types: ['Files'], files: [file], items: [{ webkitGetAsEntry: () => ({ isDirectory: true }) }],
    } });
    document.body.dispatchEvent(event);
    await fixture.whenStable();
    expect(event.defaultPrevented).toBe(true);
    expect(enqueuePath).toHaveBeenCalledWith('C:\\Dropped');
    fixture.destroy();
  });
});



describe('GlobalDropRouter SaveSphere target (32-SS3, Milestone 901)', () => {
  // The drop rules load on demand (a lazy chunk, Milestone 904), so a capture lands a few ticks after the drop: wait for the import and the submits that follow it.
  const settled = async (fixture: { whenStable(): Promise<unknown> }): Promise<void> => {
    await import('../../../core/savesphere/savesphere-capture-drop');
    await new Promise((resolve) => setTimeout(resolve, 20));
    await fixture.whenStable();
  };
  const originalDude = window.dude;
  afterEach(() => Object.defineProperty(window, 'dude', { value: originalDude, configurable: true }));

  function setup(url: string, submit = vi.fn().mockResolvedValue({ ok: true, result: { key: 'capture-key-0001', state: 'locally-saved', ackMs: 3, fileCount: 1, message: null } })) {
    const open = vi.fn();
    const offer = vi.fn();
    Object.defineProperty(window, 'dude', { value: fakeElectronBridge({
      capture: { submit, list: async () => ({ ok: true, result: [] }), retry: async () => ({ ok: true, result: { retried: true } }), discard: async () => ({ ok: true, result: { discarded: true } }), status: async () => ({ ok: true, result: { blockedBy: null, message: null, counts: { locallySaved: 0, pendingUpload: 0, savedToHub: 0, failed: 0 }, nextAttemptAt: null, draining: false } }), onChanged: () => () => {} },
    }), configurable: true });
    TestBed.configureTestingModule({ providers: [
      { provide: PlatformService, useValue: { isDesktop: () => true } },
      { provide: QuickLauncherService, useValue: { promote: vi.fn().mockResolvedValue(undefined) } },
      { provide: ToolRegistryService, useValue: { getAll: () => [], getById: () => undefined } },
      { provide: ToolLauncherService, useValue: { open } },
      { provide: FileDropHandoffService, useValue: { offer } },
      { provide: Router, useValue: { url } },
    ] });
    const fixture = TestBed.createComponent(GlobalDropRouter);
    return { fixture, submit, open, offer };
  }

  function drop(data: Record<string, unknown>, target: EventTarget = document.body): DragEvent {
    const event = new Event('drop', { bubbles: true, cancelable: true }) as DragEvent;
    Object.defineProperty(event, 'dataTransfer', { value: { getData: () => '', items: [], files: [], ...data } });
    target.dispatchEvent(event);
    return event;
  }

  it('captures a dropped file on the SaveSphere destination (channel drop) instead of routing it to a tool', async () => {
    const { fixture, submit, open, offer } = setup('/savesphere/inbox');
    const file = new File(['x'], 'notes.txt');
    const event = drop({ types: ['Files'], files: [file] });
    await settled(fixture);
    expect(event.defaultPrevented).toBe(true);
    expect(submit).toHaveBeenCalledTimes(1);
    expect(submit).toHaveBeenCalledWith({ channel: 'drop' }, [file]);
    expect(open).not.toHaveBeenCalled();
    expect(offer).not.toHaveBeenCalled();
    fixture.detectChanges();
    expect(fixture.nativeElement.textContent).toContain('Saved 1 capture on this device');
    fixture.destroy();
  });

  it('captures several files one by one, a link as a bookmark and plain text as a note, and says what it skipped', async () => {
    const { fixture, submit } = setup('/savesphere');
    drop({ types: ['Files'], files: [new File(['a'], 'a.txt'), new File(['b'], 'b.txt')], items: [{ kind: 'file', webkitGetAsEntry: () => ({ isDirectory: false }) }, { kind: 'file', webkitGetAsEntry: () => ({ isDirectory: false }) }] });
    await settled(fixture);
    expect(submit).toHaveBeenCalledTimes(2);
    submit.mockClear();
    drop({ types: ['text/uri-list'], getData: (type: string) => (type === 'text/uri-list' ? 'https://example.com/a\n# comment\nhttps://example.com/b' : '') });
    await settled(fixture);
    expect(submit).toHaveBeenNthCalledWith(1, { channel: 'drop', url: 'https://example.com/a' }, []);
    expect(submit).toHaveBeenNthCalledWith(2, { channel: 'drop', url: 'https://example.com/b' }, []);
    submit.mockClear();
    drop({ types: ['text/plain'], getData: (type: string) => (type === 'text/plain' ? 'remember this' : '') });
    await settled(fixture);
    expect(submit).toHaveBeenCalledWith({ channel: 'drop', text: 'remember this' }, []);
    fixture.destroy();
  });

  it('words a refused capture without leaking what the Agent said', async () => {
    const submit = vi.fn().mockResolvedValue({ ok: false, error: { code: 'file-unreadable', message: 'C:\\secret\\path.txt could not be opened' } });
    const { fixture } = setup('/savesphere', submit);
    drop({ types: ['Files'], files: [new File(['x'], 'x.txt')] });
    await settled(fixture);
    fixture.detectChanges();
    expect(fixture.nativeElement.textContent).toContain('1 could not be saved. A file could not be read');
    expect(fixture.nativeElement.textContent).not.toContain('secret');
    fixture.destroy();
  });

  it('does not capture away from SaveSphere, in the vault, or when a tool\u2019s own drop target takes the drop', async () => {
    for (const url of ['/tools/json', '/savesphere/vault', '/']) {
      const { fixture, submit } = setup(url);
      drop({ types: ['text/plain'], getData: () => 'plain text' });
      drop({ types: ['Files'], files: [new File(['x'], 'x.txt')] });
      await settled(fixture);
      expect(submit).not.toHaveBeenCalled();
      fixture.destroy();
      TestBed.resetTestingModule();
    }
    const { fixture, submit } = setup('/savesphere/inbox');
    const local = document.createElement('div');
    local.setAttribute('data-dude-file-drop', '');
    document.body.appendChild(local);
    drop({ types: ['Files'], files: [new File(['x'], 'x.txt')] }, local);
    await settled(fixture);
    expect(submit).not.toHaveBeenCalled();
    local.remove();
    fixture.destroy();
  });

  it('leaves text dragged into a field to the field', async () => {
    const { fixture, submit } = setup('/savesphere');
    const input = document.createElement('textarea');
    document.body.appendChild(input);
    const event = drop({ types: ['text/plain'], getData: () => 'typed here' }, input);
    await settled(fixture);
    expect(submit).not.toHaveBeenCalled();
    expect(event.defaultPrevented).toBe(false);
    input.remove();
    fixture.destroy();
  });
});
