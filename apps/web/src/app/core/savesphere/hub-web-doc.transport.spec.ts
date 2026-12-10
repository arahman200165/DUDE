import { afterEach, describe, expect, it, vi } from 'vitest';
import { HUB_SAVESPHERE_DOC_PATH } from '@dude-devtools/contracts/hub';
import { DOC_BACKOFF_MAX_MS, DOC_BACKOFF_MIN_MS, createHubWebDocTransport, type DocSocketLike } from './hub-web-doc.transport';
import type { SaveSphereDocLinkDown, SaveSphereDocLinkEvents } from './savesphere-doc-transport';

class FakeSocket implements DocSocketLike {
  binaryType = '';
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;
  onerror: (() => void) | null = null;
  readonly sent: Array<string | Uint8Array> = [];
  closedWith: number | null = null;
  constructor(readonly url: string) {}
  send(data: string | Uint8Array): void {
    this.sent.push(data);
  }
  close(code?: number): void {
    this.closedWith = code ?? null;
  }
  serve(message: unknown): void {
    this.onmessage?.({ data: typeof message === 'string' ? message : JSON.stringify(message) });
  }
}

function rig(connection = { set: vi.fn() }) {
  const sockets: FakeSocket[] = [];
  const downs: SaveSphereDocLinkDown[] = [];
  const events: SaveSphereDocLinkEvents & { welcomes: number; controls: unknown[]; frames: Uint8Array[] } = {
    welcomes: 0,
    controls: [],
    frames: [],
    welcome() { this.welcomes += 1; },
    control(message) { this.controls.push(message); },
    frame(data) { this.frames.push(data); },
    down(down) { downs.push(down); },
  };
  const link = createHubWebDocTransport({
    connection,
    openSocket: (url) => { const socket = new FakeSocket(url); sockets.push(socket); return socket; },
    socketUrl: () => `ws://hub.test${HUB_SAVESPHERE_DOC_PATH}`,
    isVisible: () => true,
  }).start(events);
  return { sockets, downs, events, link, connection };
}

const welcome = { type: 'welcome', protocolVersion: 3, sessionKind: 'owner-cookie', heartbeatIntervalMs: 5000 };

describe('createHubWebDocTransport', () => {
  afterEach(() => vi.useRealTimers());

  it('says hello with protocol 3 on open, welcomes, relays control and binary frames, and heartbeats', () => {
    vi.useFakeTimers();
    const { sockets, events, link } = rig();
    const socket = sockets[0]!;
    expect(socket.url).toContain(HUB_SAVESPHERE_DOC_PATH);
    expect(socket.binaryType).toBe('arraybuffer');
    socket.onopen?.();
    expect(JSON.parse(socket.sent[0] as string)).toMatchObject({ type: 'hello', minHubProtocol: 3 });

    link.sendControl({ type: 'open', channel: 1, item: 'a' }); // before welcome: held back
    expect(socket.sent).toHaveLength(1);
    socket.serve(welcome);
    expect(events.welcomes).toBe(1);
    link.sendControl({ type: 'open', channel: 1, item: 'a' });
    link.sendFrame(new Uint8Array([1, 0, 0]));
    expect(JSON.parse(socket.sent[1] as string)).toEqual({ type: 'open', channel: 1, item: 'a' });
    expect(socket.sent[2]).toEqual(new Uint8Array([1, 0, 0]));

    socket.serve({ type: 'opened', channel: 1, item: 'a', seq: 4 });
    socket.onmessage?.({ data: new Uint8Array([1, 0, 0]).buffer });
    expect(events.controls).toEqual([{ type: 'opened', channel: 1, item: 'a', seq: 4 }]);
    expect(events.frames).toHaveLength(1);

    vi.advanceTimersByTime(5000);
    expect(JSON.parse(socket.sent.at(-1) as string)).toEqual({ type: 'heartbeat' });
    link.stop();
    expect(socket.closedWith).toBe(1000);
  });

  it('reconnects with exponential backoff capped at 30 s, and reconnectNow skips the wait', () => {
    vi.useFakeTimers();
    const { sockets, downs, link } = rig();
    sockets[0]!.onclose?.({ code: 1006 });
    expect(downs).toEqual([{ kind: 'retry' }]);
    expect(sockets).toHaveLength(1);
    vi.advanceTimersByTime(DOC_BACKOFF_MIN_MS);
    expect(sockets).toHaveLength(2);
    sockets[1]!.onclose?.({ code: 1006 });
    vi.advanceTimersByTime(DOC_BACKOFF_MIN_MS * 2 - 1);
    expect(sockets).toHaveLength(2);
    vi.advanceTimersByTime(1);
    expect(sockets).toHaveLength(3);
    sockets[2]!.onclose?.({ code: 1006 });
    link.reconnectNow();
    expect(sockets).toHaveLength(4);
    for (let attempt = 0; attempt < 8; attempt += 1) {
      sockets.at(-1)!.onclose?.({ code: 1006 });
      vi.advanceTimersByTime(DOC_BACKOFF_MAX_MS);
    }
    expect(sockets.length).toBe(12);
    link.stop();
  });

  it('reads close codes: session gone, Hub moved and incompatible are terminal and tell the shared connection; others are retried', () => {
    const cases: Array<[number, string, string | null]> = [[4001, 'session-expired', 'session-expired'], [4003, 'session-expired', 'session-expired'], [4004, 'transferred', 'transferred'], [4008, 'incompatible', 'incompatible']];
    for (const [code, reason, shared] of cases) {
      const { sockets, downs, connection } = rig({ set: vi.fn() });
      sockets[0]!.onclose?.({ code });
      expect(downs).toEqual([{ kind: 'terminal', reason }]);
      expect(connection.set).toHaveBeenCalledWith(shared);
    }
    vi.useFakeTimers();
    const retried = rig();
    retried.sockets[0]!.onclose?.({ code: 4010 });
    expect(retried.downs).toEqual([{ kind: 'retry' }]);
    expect(retried.connection.set).not.toHaveBeenCalled();
    retried.link.stop();
  });

  it('drops frames until the Hub has welcomed and ignores malformed text', () => {
    const { sockets, events, link } = rig();
    const socket = sockets[0]!;
    socket.onmessage?.({ data: new Uint8Array([1]) });
    socket.serve('not json');
    socket.serve({ type: 'ack', channel: 1, seq: 1, duplicate: false });
    expect(events.frames).toHaveLength(0);
    expect(events.controls).toHaveLength(0);
    link.stop();
  });
});
