import { PipelineStep, PipelineStepResult, PipelineValue } from "@dude-devtools/contracts/shared/models/pipeline-step.model";
import { analyzeByteFrequency } from "./byte-frequency-analyzer-logic.js";

/** Pipeline-step adapter for the Byte Frequency Analyzer tool. Runs on the main thread, not via its `.worker.ts` variant. */
export const pipelineStep: PipelineStep = {
  accepts: ['file'],
  produces: ['json'],
  async run(input: PipelineValue): Promise<PipelineStepResult> {
    if (input.type !== 'file') {
      return { ok: false, error: { message: 'Byte Frequency Analyzer expects file input.', kind: 'invalid-input' } };
    }

    let bytes: Uint8Array;
    try {
      bytes = Uint8Array.from(atob(input.value.base64.trim()), (char) => char.charCodeAt(0));
    } catch {
      return { ok: false, error: { message: 'File content is not valid Base64.', kind: 'invalid-input' } };
    }

    return { ok: true, output: { type: 'json', value: analyzeByteFrequency(bytes) } };
  },
};
