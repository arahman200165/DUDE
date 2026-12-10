import '../../core/platform/worker-engine-host.adapter';
/// <reference lib="webworker" />

import { errorMessage, resultMessage, WorkerRequestMessage } from "@dude-devtools/tool-engine/core/workers/worker-protocol";
import { HashOutput, computeHashes } from "@dude-devtools/crypto/hash-compute";
import { HashComputePayload } from "@dude-devtools/tool-engine/tools/hash/hash-compute-payload";

export function handleMessage({ data }: MessageEvent<WorkerRequestMessage<HashComputePayload>>): void {
  const { id, payload } = data;

  computeHashes(payload.text, payload.algorithms)
    .then((result: readonly HashOutput[]) => postMessage(resultMessage(id, result)))
    .catch((error: unknown) => postMessage(errorMessage(id, error)));
}

addEventListener('message', handleMessage);
