import { WorkspaceSnapshot, WorkspaceStep } from "@dude-devtools/contracts/shared/models/workspace-step.model";
import { readStorageValue, writeStorageValue } from '../../core/workspace/workspace-storage-bridge';
import { SmartQuotesOptions } from "@dude-devtools/tool-engine/tools/smart-quotes-normalizer/smart-quotes-normalize";

const TOOL_ID = 'smart-quotes-normalizer';

export const workspaceStep: WorkspaceStep = {
  historyEligible: true,

  snapshot(): WorkspaceSnapshot | undefined {
    const input = readStorageValue<string>(TOOL_ID, 'input', 'session');
    if (!input) return undefined;

    const options = readStorageValue<SmartQuotesOptions>(TOOL_ID, 'options', 'local');
    const preview = input.length > 40 ? `${input.slice(0, 40)}…` : input;
    return { state: { input, options }, summary: `Normalized quotes: "${preview}"` };
  },

  restore(state): void {
    if (typeof state['input'] === 'string') writeStorageValue(TOOL_ID, 'input', 'session', state['input']);
    if (state['options'] && typeof state['options'] === 'object') {
      writeStorageValue(TOOL_ID, 'options', 'local', state['options']);
    }
  },
};
