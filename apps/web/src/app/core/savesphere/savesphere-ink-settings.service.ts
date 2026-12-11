import { Injectable, inject } from '@angular/core';
import {
  INK_DEFAULT_COLOUR, INK_DEFAULT_COLOUR_KEY, INK_DEFAULT_TOOL, INK_DEFAULT_TOOL_KEY, INK_DEFAULT_WIDTH_INDEX, INK_DRAW_WITH_FINGER_KEY, INK_HIGHLIGHTER_WIDTH_KEY, INK_PEN_WIDTH_KEY,
  INK_SETTINGS_NAMESPACE, decodeInkDefaultColour, decodeInkDefaultTool, decodeInkWidthIndex,
  type InkDefaultTool, type InkWidthIndex,
} from '@dude-devtools/persistence';
import { PersistenceService } from '../persistence/persistence.service';

/**
 * The SaveSphere ink preferences of this device (32-SS4, Milestone 970; PD-221, PD-235): the "Draw with finger or mouse" toggle (`device` scope, never synced) and the default tool, default colour and
 * the two width indexes (`environment` scope). All five are core entries in `SETTING_DEFINITIONS`; the editor shell seeds its `InkToolState` from them and writes the toolbar's choices back, and
 * Settings > SaveSphere edits the same signals. Nothing is stored until a value is changed (`writeDefault: false`).
 */
@Injectable({ providedIn: 'root' })
export class SaveSphereInkSettings {
  private readonly persistence = inject(PersistenceService);

  readonly drawWithFingerOrMouse = this.persistence.signal<boolean>(INK_SETTINGS_NAMESPACE, INK_DRAW_WITH_FINGER_KEY, 'local', false, {
    writeDefault: false,
    decode: (raw) => (raw === true ? true : raw === false ? false : null),
  });
  readonly defaultTool = this.persistence.signal<InkDefaultTool>(INK_SETTINGS_NAMESPACE, INK_DEFAULT_TOOL_KEY, 'local', INK_DEFAULT_TOOL, { writeDefault: false, decode: decodeInkDefaultTool });
  readonly defaultColour = this.persistence.signal<string>(INK_SETTINGS_NAMESPACE, INK_DEFAULT_COLOUR_KEY, 'local', INK_DEFAULT_COLOUR, { writeDefault: false, decode: decodeInkDefaultColour });
  readonly penWidthIndex = this.persistence.signal<InkWidthIndex>(INK_SETTINGS_NAMESPACE, INK_PEN_WIDTH_KEY, 'local', INK_DEFAULT_WIDTH_INDEX, { writeDefault: false, decode: decodeInkWidthIndex });
  readonly highlighterWidthIndex = this.persistence.signal<InkWidthIndex>(INK_SETTINGS_NAMESPACE, INK_HIGHLIGHTER_WIDTH_KEY, 'local', INK_DEFAULT_WIDTH_INDEX, { writeDefault: false, decode: decodeInkWidthIndex });
}
