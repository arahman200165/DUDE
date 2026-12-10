import { HashAlgorithm } from "@dude-devtools/crypto/hash-compute";

export interface HashComputePayload {
  readonly text: string;
  readonly algorithms: readonly HashAlgorithm[];
}
