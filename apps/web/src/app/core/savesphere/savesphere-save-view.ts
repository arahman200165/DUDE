import { saveStateLabel, type SaveState, type SaveStatus } from '@dude-devtools/savesphere/save-state';

/** The glyph and tone a save-state chip uses; color is paired with the text label and a glyph, never alone. */
export type SaveStateTone = 'ok' | 'busy' | 'error';

export interface SaveStateView {
  readonly state: SaveState;
  /** The closed PD-164 label: `locally saved`, `pending upload`, `saved to Hub` or `failed`. */
  readonly label: string;
  readonly tone: SaveStateTone;
  /** What a polite live region says on a change. */
  readonly announcement: string;
  /** Edits waiting for the Hub, shown as a count beside a pending or failed state. */
  readonly outstanding: number;
}

const TONES: Readonly<Record<SaveState, SaveStateTone>> = { 'locally-saved': 'busy', 'pending-upload': 'busy', 'saved-to-hub': 'ok', failed: 'error' };

export function saveStateView(status: SaveStatus): SaveStateView {
  const label = saveStateLabel(status.state);
  return { state: status.state, label, tone: TONES[status.state], announcement: `Save state: ${label}`, outstanding: status.outstanding };
}
