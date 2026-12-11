import { describe, expect, it } from 'vitest';
import { findSettingDefinition } from './core-setting-definitions.js';
import {
  INK_DEFAULT_COLOUR, INK_DEFAULT_COLOUR_KEY, INK_DEFAULT_TOOL, INK_DEFAULT_TOOL_KEY, INK_DEFAULT_WIDTH_INDEX, INK_DRAW_WITH_FINGER_KEY, INK_HIGHLIGHTER_WIDTH_KEY,
  INK_HANDWRITING_CONSENTS, INK_HANDWRITING_CONSENT_KEY, INK_PEN_WIDTH_KEY, INK_SETTINGS_NAMESPACE, decodeInkDefaultColour, decodeInkHandwritingConsent, decodeInkDefaultTool, decodeInkWidthIndex, isInkDrawWithFingerOn,
} from './ink-settings.js';
import { isSyncableSettingKey } from './syncable-key.js';
import { resolveKvScope } from './kv-scope.js';

describe('SaveSphere ink settings (PD-221, PD-235)', () => {
  it('the finger toggle is a core, device-scoped, unjournaled, default-off key that never syncs', () => {
    expect(findSettingDefinition(INK_SETTINGS_NAMESPACE, INK_DRAW_WITH_FINGER_KEY)).toMatchObject({ scope: 'device', journal: false, defaultValue: false, storage: 'kv', owner: 'core', key: 'savesphere.ink:drawWithFingerOrMouse' });
    expect(resolveKvScope(INK_SETTINGS_NAMESPACE, INK_DRAW_WITH_FINGER_KEY, 'local')).toBe('device');
    expect(isSyncableSettingKey(INK_SETTINGS_NAMESPACE, INK_DRAW_WITH_FINGER_KEY, [])).toBe(false);
  });

  it('the default tool, colour and widths are environment preferences with the documented defaults', () => {
    expect(findSettingDefinition(INK_SETTINGS_NAMESPACE, INK_DEFAULT_TOOL_KEY)).toMatchObject({ scope: 'environment', defaultValue: INK_DEFAULT_TOOL, journal: true });
    expect(findSettingDefinition(INK_SETTINGS_NAMESPACE, INK_DEFAULT_COLOUR_KEY)).toMatchObject({ scope: 'environment', defaultValue: 'auto', journal: true });
    for (const key of [INK_PEN_WIDTH_KEY, INK_HIGHLIGHTER_WIDTH_KEY]) {
      expect(findSettingDefinition(INK_SETTINGS_NAMESPACE, key)).toMatchObject({ scope: 'environment', defaultValue: INK_DEFAULT_WIDTH_INDEX });
      expect(isSyncableSettingKey(INK_SETTINGS_NAMESPACE, key, [])).toBe(true);
    }
    expect(INK_DEFAULT_COLOUR).toBe('auto');
  });

  it('decoders accept only valid stored values', () => {
    expect([true, false, 'true', 1, null].map(isInkDrawWithFingerOn)).toEqual([true, false, false, false, false]);
    expect(decodeInkDefaultTool('lasso')).toBe('lasso');
    expect(decodeInkDefaultTool('brush')).toBeNull();
    expect(decodeInkDefaultColour('auto')).toBe('auto');
    expect(decodeInkDefaultColour('#FF0000')).toBe('#ff0000');
    expect(decodeInkDefaultColour('red')).toBeNull();
    expect(decodeInkDefaultColour('#12345')).toBeNull();
    expect([0, 1, 2, 3, '1', -1].map(decodeInkWidthIndex)).toEqual([0, 1, 2, null, null, null]);
  });

  it('the handwriting model consent is a core, device-scoped, unjournaled key that never syncs and defaults to unset (PD-224, PD-235)', () => {
    expect(findSettingDefinition(INK_SETTINGS_NAMESPACE, INK_HANDWRITING_CONSENT_KEY)).toMatchObject({ scope: 'device', journal: false, defaultValue: 'unset', storage: 'kv', owner: 'core', key: 'savesphere.ink:handwritingModelConsent' });
    expect(resolveKvScope(INK_SETTINGS_NAMESPACE, INK_HANDWRITING_CONSENT_KEY, 'local')).toBe('device');
    expect(isSyncableSettingKey(INK_SETTINGS_NAMESPACE, INK_HANDWRITING_CONSENT_KEY, [])).toBe(false);
    expect(INK_HANDWRITING_CONSENTS).toEqual(['unset', 'accepted', 'declined']);
  });

  it('the consent decoder never turns an unknown value into accepted', () => {
    expect(['unset', 'accepted', 'declined'].map(decodeInkHandwritingConsent)).toEqual(['unset', 'accepted', 'declined']);
    expect([true, 'Accepted', 'yes', 1, null, undefined, ''].map(decodeInkHandwritingConsent)).toEqual(['unset', 'unset', 'unset', 'unset', 'unset', 'unset', 'unset']);
  });
});
