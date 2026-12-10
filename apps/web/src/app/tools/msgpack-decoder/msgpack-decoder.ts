import { Component, computed, signal } from '@angular/core';
import { ToolShell } from '../../shared/components/tool-shell/tool-shell';
import { BinaryFormatViewer } from '../../shared/components/binary-format-viewer/binary-format-viewer';
import { BusyIndicatorStatus } from '../../shared/components/busy-indicator/busy-indicator';
import { binaryValueToTree } from "@dude-devtools/tool-engine/shared/components/binary-format-viewer/binary-value-tree";
import { decodeMsgpack, MsgpackDecodeResult } from "@dude-devtools/tool-engine/tools/msgpack-decoder/msgpack-decode";

@Component({
  selector: 'app-msgpack-decoder',
  imports: [ToolShell, BinaryFormatViewer],
  templateUrl: './msgpack-decoder.html',
})
export class MsgpackDecoder {
  protected readonly fileName = signal<string | null>(null);
  protected readonly result = signal<MsgpackDecodeResult | null>(null);
  protected readonly status = signal<BusyIndicatorStatus>('idle');

  protected readonly errorMessage = computed(() => {
    const current = this.result();
    return current && !current.ok ? current.error.message : null;
  });

  protected readonly treeNodes = computed(() => {
    const current = this.result();
    return current?.ok ? binaryValueToTree(current.value, this.fileName() ?? 'root') : null;
  });

  protected async onFileSelected(file: File): Promise<void> {
    this.fileName.set(file.name);
    this.status.set('running');
    const buffer = await file.arrayBuffer();
    const result = decodeMsgpack(new Uint8Array(buffer));
    this.result.set(result);
    this.status.set(result.ok ? 'done' : 'error');
  }

  protected onRejected(message: string): void {
    this.fileName.set(null);
    this.result.set({ ok: false, error: { message } });
    this.status.set('error');
  }
}
