/**
 * The pure rules of the SaveSphere **Work device** mode (32-SS3, Milestone 908 part B; PD-193): when the employer-policy reminder applies and its fixed words. The storage names and the
 * `work` source label live in `@dude-devtools/persistence` (`work-device.ts`) so the desktop Agent reads the same ones; the setting itself is `__device__:workDevice` (`device` scope, never synced).
 * No signal, no network: the reminder component and the panels only ask these what to show.
 */
export type EmployerReminderFeature = 'watched-folders' | 'mirror' | 'graph';

export const EMPLOYER_REMINDER_TITLE = "Check your employer's rules first";

export const EMPLOYER_REMINDER_TEXT: Readonly<Record<EmployerReminderFeature, string>> = {
  'watched-folders':
    'Watched folders copy the files you choose into SaveSphere. On a work computer that can move company documents out of the places your employer controls. Make sure your employer allows it, and pick only folders that hold your own notes.',
  mirror:
    'The mirror writes your SaveSphere notes out as files on this computer. On a work computer that puts personal notes, and anything you captured from work, where your employer may back up or inspect them. Make sure that is allowed.',
  graph:
    'A work or school Microsoft account belongs to your organisation. Connecting it lets this Hub read mail you choose from it. Your organisation may forbid that or log it. Connect it only if you are allowed to; forwarding or copying mail yourself is always the fallback.',
};

export const EMPLOYER_REMINDER_ACK_LABEL = 'I have checked that my employer allows this';

/** The authority a Graph connection signs in through; `consumers` is personal accounts only, the other two can reach a work or school account. */
export type GraphAuthorityChoice = 'common' | 'consumers' | 'organizations';

export interface EmployerReminderContext {
  /** The Work device mode of this device. */
  readonly workDevice: boolean;
  /** For `graph` only: the authority of the connection about to be made. */
  readonly authority?: GraphAuthorityChoice;
}

/**
 * Whether the reminder (with its acknowledge step) stands in front of turning the feature on. A Work device always shows it for folders and the mirror. For Graph it is also required whatever
 * the device says whenever the authority can reach a work or school account (`common`, `organizations`), because the Hub refuses the consent without it; only `consumers` on a personal
 * device skips it.
 */
export function employerReminderRequired(feature: EmployerReminderFeature, context: EmployerReminderContext): boolean {
  if (context.workDevice) return true;
  return feature === 'graph' && (context.authority ?? 'common') !== 'consumers';
}

export const WORK_DEVICE_LABEL = 'This is a work device';
export const WORK_DEVICE_HINT =
  'Off by default and set for this device only, never synced. When on, every capture made on this device is labelled work, a reminder to check your employer\'s rules appears before you turn on watched folders, the mirror or a work Microsoft connection, and your Hub is told this device is a work device.';
