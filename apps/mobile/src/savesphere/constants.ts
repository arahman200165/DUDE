/**
 * Document ceilings (PD-161), repeated here because `@dude-devtools/savesphere-doc` pulls Yjs and Hermes never runs it (PD-173). `replica.spec.ts` asserts these equal the
 * Agent's copy; the Agent's own spec asserts its copy equals the doc package.
 */
export const DOC_STATE_CEILING_BYTES = 4 * 1024 * 1024;
export const DOC_UPDATE_CEILING_BYTES = 256 * 1024;
/** One HTTP batch push carries at most 512 KiB of updates (PD-158). */
export const DOC_PUSH_BATCH_BYTES = 512 * 1024;
