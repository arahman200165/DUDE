import { PipelineStep, PipelineStepResult, PipelineValue } from "@dude-devtools/contracts/shared/models/pipeline-step.model";
import { parseElfHeaders } from "./elf-header-viewer-logic.js";

/** Pipeline-step adapter for the ELF Header Viewer tool. */
export const pipelineStep: PipelineStep = {
  accepts: ['file'],
  produces: ['json'],
  async run(input: PipelineValue): Promise<PipelineStepResult> {
    if (input.type !== 'file') {
      return { ok: false, error: { message: 'ELF Header Viewer expects file input.', kind: 'invalid-input' } };
    }

    let bytes: Uint8Array;
    try {
      bytes = Uint8Array.from(atob(input.value.base64.trim()), (char) => char.charCodeAt(0));
    } catch {
      return { ok: false, error: { message: 'File content is not valid Base64.', kind: 'invalid-input' } };
    }

    const result = parseElfHeaders(bytes);
    if (!result.isElf) {
      return { ok: false, error: { message: result.error, kind: 'invalid-input' } };
    }

    return { ok: true, output: { type: 'json', value: result } };
  },
};
