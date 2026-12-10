/**
 * Document ceilings (PD-161, final at Milestone 861). The Agent never imports `@dude-devtools/savesphere-doc` because that package
 * pulls Yjs (PD-169), so the two numbers are repeated here; `tests/savesphere-agent-log.spec.ts` asserts they equal
 * `DOC_STATE_CEILING_BYTES` and `DOC_UPDATE_CEILING_BYTES` in the doc package.
 */
export const DOC_STATE_CEILING_BYTES = 4 * 1024 * 1024;
export const DOC_UPDATE_CEILING_BYTES = 256 * 1024;
/** One HTTP batch push carries at most 512 KiB of updates (PD-158). */
export const DOC_PUSH_BATCH_BYTES = 512 * 1024;
