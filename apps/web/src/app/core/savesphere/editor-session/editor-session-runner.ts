import type { DesktopEditorBridge, DesktopMirrorIncomingEvent, DesktopMirrorIncomingResult } from '@dude-devtools/contracts/shared/models/platform-bridge.model';
import { editorSaveToIncomingEvent } from './editor-session-rules';

/**
 * Brings the saves of external-editor sessions back into their notes (32-SS3, Milestone 921, PD-196): takes what main settled (`takeSaves`), hands each to the SAME handler the mirror's folder events go
 * through (`MirrorIncomingHandler.handle`: same-block check, `mergeText3`, forward edit that keeps block IDs) and answers (`resolveSave`). One save at a time, so two edits never race on one document; a
 * failure a retry can fix is answered `retry` by the handler, and main offers the save again later. Plain TypeScript: no Angular, no Yjs.
 */
export interface EditorSaveHandler { handle(event: DesktopMirrorIncomingEvent): Promise<DesktopMirrorIncomingResult> }

export class EditorSessionRunner {
  private running: Promise<void> | null = null;
  private again = false;
  private stopped = false;
  /** Saves handed to the handler (for specs and diagnostics). */
  handled = 0;

  constructor(private readonly options: { readonly bridge: Pick<DesktopEditorBridge, 'takeSaves' | 'resolveSave'>; readonly handler: EditorSaveHandler }) {}

  stop(): void { this.stopped = true; }

  /** Takes and handles saves until main has none left. A call while a pass runs asks for one more pass and joins it. */
  pump(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    if (this.running !== null) { this.again = true; return this.running; }
    this.running = (async () => {
      try {
        do {
          this.again = false;
          for (;;) {
            if (this.stopped) return;
            const taken = await this.options.bridge.takeSaves();
            if (!taken.ok || taken.result.events.length === 0) break;
            for (const save of taken.result.events) {
              if (this.stopped) return;
              const result = await this.options.handler.handle(editorSaveToIncomingEvent(save));
              this.handled += 1;
              await this.options.bridge.resolveSave(result).catch(() => undefined);
            }
          }
        } while (this.again && !this.stopped);
      } catch {
        // main is not answering: the next ping or timer pumps again
      } finally { this.running = null; }
    })();
    return this.running;
  }
}
