import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const mock = vi.hoisted(() => {
  const state = {
    handlers: new Map<string, (...args: any[]) => any>(),
    listeners: new Map<string, (...args: any[]) => any>(),
    shortcuts: new Map<string, () => void>(),
    taken: new Set<string>(),
    windows: [] as any[],
    docs: new Map<string, unknown>(),
    saveFails: false,
    clipboard: 'copied text',
    dialog: { canceled: false, filePaths: [] as string[] },
    events: new Set<(e: any) => void>(),
  };
  return state;
});

vi.mock('electron', () => {
  class FakeWindow {
    options: any; visible = false; destroyed = false; sent: Array<[string, unknown]> = []; handlers = new Map<string, (...a: any[]) => void>();
    webContentsHandlers = new Map<string, (...a: any[]) => void>();
    webContents = {
      setWindowOpenHandler: vi.fn(), on: (e: string, h: (...a: any[]) => void) => { this.webContentsHandlers.set(e, h); },
      send: (c: string, p: unknown) => { this.sent.push([c, p]); }, isDestroyed: () => this.destroyed,
    };
    constructor(options: any) { this.options = options; mock.windows.push(this); }
    setMenuBarVisibility() {}
    on(e: string, h: (...a: any[]) => void) { this.handlers.set(e, h); }
    async loadFile(path: string) { this.loaded = path; }
    loaded = '';
    setBounds() {}
    isMinimized() { return false; } restore() {}
    show() { this.visible = true; } hide() { this.visible = false; } focus() {}
    isVisible() { return this.visible; } isDestroyed() { return this.destroyed; }
    destroy() { this.destroyed = true; this.handlers.get('closed')?.(); }
    static getAllWindows() { return mock.windows; }
  }
  return {
    app: { getPath: () => 'C:/ud', isPackaged: false },
    BrowserWindow: FakeWindow,
    clipboard: { readText: () => mock.clipboard },
    dialog: { showOpenDialog: async () => mock.dialog },
    screen: { getCursorScreenPoint: () => ({ x: 0, y: 0 }), getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1080 } }) },
    globalShortcut: {
      register: (accelerator: string, cb: () => void) => { if (mock.taken.has(accelerator)) return false; mock.shortcuts.set(accelerator, cb); return true; },
      unregister: (accelerator: string) => { mock.shortcuts.delete(accelerator); },
    },
    ipcMain: {
      handle: (c: string, h: (...a: any[]) => any) => mock.handlers.set(c, h),
      on: (c: string, h: (...a: any[]) => any) => mock.listeners.set(c, h),
    },
  };
});
vi.mock('../appearance-bridge', () => ({ loadNativeAppearance: async () => ({ background: '#101010' }) }));
vi.mock('../device-store/device-docs', () => ({
  loadDoc: async (name: string, decode: (raw: unknown) => unknown, fallback: unknown) => (mock.docs.has(name) ? (decode(mock.docs.get(name)) ?? fallback) : fallback),
  saveDoc: async (name: string, value: unknown) => { if (mock.saveFails) throw new Error('disk'); mock.docs.set(name, value); },
}));

import { pathToFileURL } from 'node:url';
import { QUICK_CAPTURE_CHANNELS as C } from './quick-capture-contract';
import {
  QUICK_CAPTURE_HOTKEY_DOC, destroyQuickCapture, getQuickCaptureHotkey, hideQuickCapture, isQuickCapturePage, prewarmQuickCapture, quickCapturePagePath, registerQuickCaptureHandlers,
  registerQuickCaptureHotkey, resetQuickCaptureForTesting, setQuickCaptureHotkey, summonQuickCapture, unregisterQuickCaptureHotkey,
} from './quick-capture';
import type { DeviceStoreHost } from '../device-store/agent-host';
import { DeviceStoreError } from '../device-store/agent-host';

const mainWc = { id: 'main' };
const mainWindow = { webContents: mainWc, isDestroyed: () => false, handlers: new Map<string, () => void>(), on(e: string, h: () => void) { this.handlers.set(e, h); } } as any;
const pageFrame = () => ({ url: pathToFileURL(quickCapturePagePath()).href });
let hostCalls: Array<{ method: string; params: any }>;
let hostHandler: (method: string, params: any) => unknown;
const host = { call: async (method: string, params: unknown) => { hostCalls.push({ method, params }); const out = hostHandler(method, params); if (out instanceof Error) throw out; return out; }, onEvent: (l: (e: any) => void) => { mock.events.add(l); return () => mock.events.delete(l); } } as unknown as DeviceStoreHost;
const STATUS = { blockedBy: null, message: null, counts: { locallySaved: 0, pendingUpload: 0, savedToHub: 0, failed: 0 }, nextAttemptAt: null, draining: false };
const quick = () => mock.windows[mock.windows.length - 1];
const invoke = (channel: string, event: any, ...args: unknown[]) => mock.handlers.get(channel)!(event, ...args);
const fromPage = () => ({ sender: quick().webContents, senderFrame: pageFrame() });

beforeEach(() => {
  resetQuickCaptureForTesting();
  mock.handlers.clear(); mock.listeners.clear(); mock.shortcuts.clear(); mock.taken.clear(); mock.windows.length = 0; mock.docs.clear(); mock.events.clear();
  mock.saveFails = false; mock.clipboard = 'copied text'; mock.dialog = { canceled: false, filePaths: [] };
  mainWindow.handlers.clear();
  hostCalls = [];
  hostHandler = (method) => (method === 'capture.status' ? STATUS : { key: 'capture-key-0001', state: 'locally-saved', ackMs: 4, fileCount: 0, blockedBy: null, message: null });
  registerQuickCaptureHandlers(mainWindow, () => host);
});

describe('quick-capture window', () => {
  it('is hardened: frameless, always on top, off the taskbar, hidden until summoned, isolated and sandboxed with its own preload', async () => {
    await prewarmQuickCapture();
    const o = quick().options;
    expect(o).toMatchObject({ show: false, frame: false, alwaysOnTop: true, skipTaskbar: true });
    expect(o.webPreferences).toMatchObject({ contextIsolation: true, nodeIntegration: false, sandbox: true });
    expect(o.webPreferences.preload).toMatch(/quick-capture[\\/]quick-capture-preload\.js$/);
    expect(quick().visible).toBe(false);
    expect(quick().loaded).toBe(quickCapturePagePath());
    expect(quick().webContents.setWindowOpenHandler.mock.results[0].value).toBeUndefined();
    expect(quick().webContentsHandlers.has('will-navigate')).toBe(true);
  });

  it('source keeps the hardened flags and never enables remote content or node', () => {
    const src = readFileSync(resolve(__dirname, 'quick-capture.ts'), 'utf-8');
    expect(src).toContain('contextIsolation: true');
    expect(src).toContain('nodeIntegration: false');
    expect(src).toContain('sandbox: true');
    expect(src).not.toMatch(/nodeIntegration:\s*true|contextIsolation:\s*false|sandbox:\s*false|webSecurity:\s*false|loadURL/);
    const html = readFileSync(resolve(__dirname, 'quick-capture.html'), 'utf-8');
    expect(html).toContain("script-src 'self'");
    expect(html.replace(/<!--[\s\S]*?-->/g, '')).not.toMatch(/<script>[^<]|\son[a-z]+=|https?:\/\/|style=/);
    expect(readFileSync(resolve(__dirname, 'quick-capture.css'), 'utf-8')).not.toMatch(/#[0-9a-f]{3,8}\b/i);
  });

  it('summon shows the window, OFFERS the clipboard and the status once the page is ready, and never submits anything', async () => {
    await summonQuickCapture();
    expect(quick().visible).toBe(true);
    expect(quick().sent).toEqual([]);
    mock.listeners.get(C.ready)!(fromPage());
    expect(quick().sent).toEqual([[C.shown, { clipboardText: 'copied text', status: STATUS, hotkeyProblem: false }]]);
    expect(hostCalls.map((c) => c.method)).toEqual(['capture.status']);
  });

  it('does not offer blank or oversized clipboard text', async () => {
    mock.clipboard = '   \n ';
    await summonQuickCapture();
    mock.listeners.get(C.ready)!(fromPage());
    expect(quick().sent[0][1]).toMatchObject({ clipboardText: null });
    hideQuickCapture();
    mock.clipboard = 'x'.repeat(300 * 1024);
    await summonQuickCapture();
    mock.listeners.get(C.ready)!(fromPage());
    expect(quick().sent.at(-1)![1]).toMatchObject({ clipboardText: null });
  });

  it('Esc and blur hide it; blur is ignored while the file dialog is open', async () => {
    await summonQuickCapture();
    const esc = { preventDefault: vi.fn() };
    quick().webContentsHandlers.get('before-input-event')!(esc, { type: 'keyDown', key: 'Escape' });
    expect(quick().visible).toBe(false);
    await summonQuickCapture();
    quick().handlers.get('blur')!();
    expect(quick().visible).toBe(false);
    await summonQuickCapture();
    mock.dialog = { canceled: false, filePaths: [] };
    let release!: () => void;
    mock.dialog = new Proxy(mock.dialog, {});
    const pick = invoke(C.pick, fromPage());
    quick().handlers.get('blur')!();
    expect(quick().visible).toBe(true);
    release?.();
    await pick;
  });

  it('is destroyed with the main window and at quit', async () => {
    await summonQuickCapture();
    const w = quick();
    mainWindow.handlers.get('closed')!();
    expect(w.destroyed).toBe(true);
    await summonQuickCapture();
    const w2 = quick();
    destroyQuickCapture();
    expect(w2.destroyed).toBe(true);
  });

  it('recognises only its own page as the sender frame', () => {
    expect(isQuickCapturePage(pathToFileURL(quickCapturePagePath()).href)).toBe(true);
    for (const url of ['https://example.com/quick-capture.html', 'file:///C:/evil.html', 'dude-devtools-app://app/index.html', 'nonsense', '']) expect(isQuickCapturePage(url)).toBe(false);
  });
});

describe('quick-capture IPC (hostile payloads)', () => {
  const channels = [C.submit, C.hide, C.attach, C.pick, C.release, C.status, C.recent, C.retry, C.openInbox];
  it.each(channels)('%s refuses a foreign sender, a foreign frame and a closed window', async (channel) => {
    await prewarmQuickCapture();
    const w = quick();
    for (const event of [{ sender: { id: 'x' } }, { sender: mainWc }, { sender: w.webContents, senderFrame: { url: 'https://evil.example/' } }, { sender: w.webContents, senderFrame: { url: 'file:///C:/evil.html' } }]) {
      expect(await invoke(channel, event, { draft: { text: 'x' } }), channel).toMatchObject({ ok: false, error: { code: 'forbidden' } });
    }
    expect(hostCalls).toEqual([]);
  });

  it('submit sends channel quick with the paths of live grants only, never a renderer path', async () => {
    await prewarmQuickCapture();
    const real = resolve(__dirname, 'quick-capture-contract.ts');
    mock.dialog = { canceled: false, filePaths: [real] };
    const picked = await invoke(C.pick, fromPage());
    expect(picked.result.attachments).toHaveLength(1);
    expect(JSON.stringify(picked)).not.toContain('desktop');
    const gid = picked.result.attachments[0].grantId;
    const out = await invoke(C.submit, fromPage(), { draft: { text: 'hello' }, grants: [gid] });
    expect(out).toMatchObject({ ok: true, result: { key: 'capture-key-0001', state: 'locally-saved' } });
    expect(hostCalls.at(-1)).toEqual({ method: 'capture.submit', params: { channel: 'quick', text: 'hello', paths: [real] } });
    // replay: a consumed grant refuses the whole capture
    expect(await invoke(C.submit, fromPage(), { draft: { text: 'again' }, grants: [gid] })).toMatchObject({ ok: false, error: { code: 'stale-attachment' } });
    expect(hostCalls.filter((c) => c.method === 'capture.submit')).toHaveLength(1);
  });

  it.each([
    [[]], [[{ draft: {}, paths: ['C:\\Windows\\win.ini'] }]], [[{ draft: { paths: ['C:\\Windows\\win.ini'] } }]], [[{ draft: {}, grants: ['C:\\Windows\\win.ini'] }]], [[{ draft: { url: 'file:///C:/x' } }]], [[{ draft: {}, grants: ['A'.repeat(32)] }]], [[null]], [['x']],
  ])('submit refuses %j without calling the agent', async (args) => {
    await prewarmQuickCapture();
    expect(await invoke(C.submit, fromPage(), ...(args as unknown[]))).toMatchObject({ ok: false });
    expect(hostCalls).toEqual([]);
  });

  it('attach and release validate their arguments; attach skips folders and missing files', async () => {
    await prewarmQuickCapture();
    for (const args of [[], [[]], [['relative']], [['C:\\a\\..\\b']], ['C:\\x']]) expect(await invoke(C.attach, fromPage(), ...(args as unknown[]))).toMatchObject({ ok: false, error: { code: 'bad-request' } });
    expect(await invoke(C.attach, fromPage(), [resolve(__dirname), resolve(__dirname, 'nope.txt')])).toEqual({ ok: true, result: { attachments: [], skipped: 2 } });
    expect(await invoke(C.release, fromPage(), 'short')).toMatchObject({ ok: false });
    expect(await invoke(C.hide, fromPage(), 'extra')).toMatchObject({ ok: false });
  });

  it('an agent refusal reaches the page as a code and message only', async () => {
    await prewarmQuickCapture();
    hostHandler = () => new DeviceStoreError('queue-full', 'The capture queue is full.');
    expect(await invoke(C.submit, fromPage(), { draft: { text: 'x' } })).toEqual({ ok: false, error: { code: 'queue-full', message: 'The capture queue is full.' } });
    hostHandler = () => new Error('C:\\secret\\boom');
    expect(JSON.stringify(await invoke(C.submit, fromPage(), { draft: { text: 'x' } }))).not.toContain('secret');
  });

  it('open, getHotkey and setHotkey are for the DUDE-DevTools window only', async () => {
    const quickEvent = { sender: { id: 'x' } };
    expect(await invoke(C.open, quickEvent)).toEqual({ ok: false, error: 'unauthorized' });
    expect(await invoke(C.setHotkey, quickEvent, 'Control+Alt+M')).toEqual({ ok: false, error: 'unauthorized' });
    expect(mock.shortcuts.size).toBe(0);
    expect(await invoke(C.setHotkey, { sender: mainWc }, 'N')).toEqual({ ok: false, error: 'invalid-accelerator' });
    expect(await invoke(C.setHotkey, { sender: mainWc }, 'Control+Alt+M', 'x')).toEqual({ ok: false, error: 'invalid-accelerator' });
    expect(await invoke(C.open, { sender: mainWc })).toEqual({ ok: true });
    expect(quick().visible).toBe(true);
  });

  it('recent lists the newest five with a preview and state only, never a staged path or an item id', async () => {
    await prewarmQuickCapture();
    const entry = (i: number) => ({ key: `capture-key-000${i}`, channel: 'quick', state: 'failed', attempts: 3, nextAttemptAt: null, errorCode: 'refused', itemId: 'item-secret', createdAt: 't', updatedAt: 't', completedAt: null, title: null, textPreview: `n${i}`, url: null, hasRemark: true, files: [{ name: 'a.txt', size: 1, mime: 'text/plain', state: 'staged' }] });
    hostHandler = (method) => (method === 'capture.list' ? [0, 1, 2, 3, 4, 5, 6].map(entry) : STATUS);
    const out = await invoke(C.recent, fromPage());
    expect(hostCalls.at(-1)).toEqual({ method: 'capture.list', params: { states: ['locally-saved', 'pending-upload', 'saved-to-hub', 'failed'], limit: 5 } });
    expect(out.result).toHaveLength(5);
    expect(out.result[0]).toEqual({ key: 'capture-key-0000', state: 'failed', errorCode: 'refused', createdAt: 't', title: null, textPreview: 'n0', url: null, fileCount: 1 });
    expect(JSON.stringify(out)).not.toMatch(/item-secret|attempts|mime/);
    expect(await invoke(C.recent, fromPage(), 'x')).toMatchObject({ ok: false, error: { code: 'bad-request' } });
    hostHandler = () => new DeviceStoreError('store-unavailable', 'The store is not available.');
    expect(await invoke(C.recent, fromPage())).toEqual({ ok: false, error: { code: 'store-unavailable', message: 'The store is not available.' } });
  });

  it('retry takes exactly one capture key and sends only it to the agent', async () => {
    await prewarmQuickCapture();
    hostHandler = () => ({ retried: true });
    expect(await invoke(C.retry, fromPage(), 'capture-key-0001')).toEqual({ ok: true, result: { retried: true } });
    expect(hostCalls.at(-1)).toEqual({ method: 'capture.retry', params: { key: 'capture-key-0001' } });
    hostCalls.length = 0;
    for (const args of [[], ['short'], [{ key: 'capture-key-0001' }], ['capture-key-0001', 'x'], ['C:/x/y/z/w']]) expect(await invoke(C.retry, fromPage(), ...(args as unknown[])), JSON.stringify(args)).toMatchObject({ ok: false });
    expect(hostCalls).toEqual([]);
  });

  it('openInbox hides the window and runs the DUDE-DevTools window callback; without one it reports not opened', async () => {
    await prewarmQuickCapture();
    expect(await invoke(C.openInbox, fromPage())).toEqual({ ok: true, result: { opened: false } });
    const opened = vi.fn();
    registerQuickCaptureHandlers(mainWindow, () => host, opened);
    await summonQuickCapture();
    expect(await invoke(C.openInbox, fromPage())).toEqual({ ok: true, result: { opened: true } });
    expect(opened).toHaveBeenCalledTimes(1);
    expect(quick().visible).toBe(false);
    expect(await invoke(C.openInbox, fromPage(), 'x')).toMatchObject({ ok: false });
    expect(opened).toHaveBeenCalledTimes(1);
  });

  it('forwards agent capture.changed to the quick window', async () => {
    await prewarmQuickCapture();
    mock.events.forEach((l) => l({ event: 'capture.changed', status: STATUS }));
    expect(quick().sent).toContainEqual([C.statusChanged, STATUS]);
  });
});

describe('quick-capture global hotkey', () => {
  it('registers Control+Alt+N by default and summons on press', async () => {
    expect(await registerQuickCaptureHotkey()).toEqual({ accelerator: 'Control+Alt+N', registered: true, error: null });
    mock.shortcuts.get('Control+Alt+N')!();
    await vi.waitFor(() => expect(mock.windows).toHaveLength(1));
    await vi.waitFor(() => expect(quick().visible).toBe(true));
  });

  it('uses the stored binding, and a conflict is surfaced without throwing or discarding the setting', async () => {
    mock.docs.set(QUICK_CAPTURE_HOTKEY_DOC, { accelerator: 'Control+Shift+K' });
    mock.taken.add('Control+Shift+K');
    expect(await registerQuickCaptureHotkey()).toEqual({ accelerator: 'Control+Shift+K', registered: false, error: 'registration-failed' });
    expect(mock.docs.get(QUICK_CAPTURE_HOTKEY_DOC)).toEqual({ accelerator: 'Control+Shift+K' });
    await summonQuickCapture();
    mock.listeners.get(C.ready)!(fromPage());
    expect(quick().sent[0][1]).toMatchObject({ hotkeyProblem: true });
  });

  it('a malformed stored value falls back to the default; null means off', async () => {
    mock.docs.set(QUICK_CAPTURE_HOTKEY_DOC, { accelerator: 5 });
    expect((await registerQuickCaptureHotkey()).accelerator).toBe('Control+Alt+N');
    mock.shortcuts.clear();
    mock.docs.set(QUICK_CAPTURE_HOTKEY_DOC, { accelerator: null });
    expect(await registerQuickCaptureHotkey()).toEqual({ accelerator: null, registered: false, error: null });
    expect(mock.shortcuts.size).toBe(0);
  });

  it('changing the hotkey registers the new one before releasing the old, persists it, and keeps the old on a conflict or a failed save', async () => {
    await registerQuickCaptureHotkey();
    mock.taken.add('Control+Alt+M');
    expect(await setQuickCaptureHotkey('Control+Alt+M')).toEqual({ ok: false, error: 'registration-failed' });
    expect([...mock.shortcuts.keys()]).toEqual(['Control+Alt+N']);
    mock.taken.clear();
    mock.saveFails = true;
    expect(await setQuickCaptureHotkey('Control+Alt+M')).toEqual({ ok: false, error: 'persistence-failed' });
    expect([...mock.shortcuts.keys()]).toEqual(['Control+Alt+N']);
    mock.saveFails = false;
    expect(await setQuickCaptureHotkey('Control+Alt+M')).toEqual({ ok: true });
    expect([...mock.shortcuts.keys()]).toEqual(['Control+Alt+M']);
    expect(mock.docs.get(QUICK_CAPTURE_HOTKEY_DOC)).toEqual({ accelerator: 'Control+Alt+M' });
    expect(getQuickCaptureHotkey()).toMatchObject({ accelerator: 'Control+Alt+M', registered: true });
    expect(await setQuickCaptureHotkey(null)).toEqual({ ok: true });
    expect(mock.shortcuts.size).toBe(0);
  });

  it('unregisters on quit', async () => {
    await registerQuickCaptureHotkey();
    unregisterQuickCaptureHotkey();
    expect(mock.shortcuts.size).toBe(0);
  });
});
