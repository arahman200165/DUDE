/**
 * The SaveSphere **Work device** mode (32-SS3, Milestone 908 part B; PD-193). A per-device setting (`__device__:workDevice`, `device` scope, never synced) that labels every capture made on
 * the device with the source account `work`, shows the employer-policy reminder before a watched folder, the mirror or a Graph connection is turned on, and is reported in the device's sync
 * state. Pure and dependency free so the renderer, the desktop Agent and a spec all read the same names.
 */
export const WORK_DEVICE_NAMESPACE = '__device__';
export const WORK_DEVICE_KEY = 'workDevice';
/** The `source.account` a Work device puts on its captures (the Graph connector uses `work:<tenant>` for the same idea on the Hub side). */
export const WORK_DEVICE_SOURCE_ACCOUNT = 'work';

/** A stored value counts only when it is exactly `true`; anything else (missing, malformed, a newer shape) is off. */
export const isWorkDeviceOn = (stored: unknown): boolean => stored === true;

/** The capture source with the Work label applied; a source that already names an account keeps it. Does not mutate its argument. */
export function withWorkDeviceSource<S extends object>(workDevice: boolean, source: S | undefined): S | undefined {
  if (!workDevice) return source;
  if (source === undefined) return { account: WORK_DEVICE_SOURCE_ACCOUNT } as unknown as S;
  return (source as { account?: string }).account === undefined ? { ...source, account: WORK_DEVICE_SOURCE_ACCOUNT } : source;
}
