import { describe, expect, it } from 'vitest';
import { findSettingDefinition } from './core-setting-definitions.js';
import { WORK_DEVICE_KEY, WORK_DEVICE_NAMESPACE, isWorkDeviceOn, withWorkDeviceSource } from './work-device.js';

describe('Work device setting (PD-193)', () => {
  it('is a core, device-scoped, unjournaled, default-off key', () => {
    expect(findSettingDefinition(WORK_DEVICE_NAMESPACE, WORK_DEVICE_KEY)).toMatchObject({ scope: 'device', journal: false, defaultValue: false, storage: 'kv', owner: 'core' });
  });

  it('counts only a stored true as on', () => {
    expect([true, false, undefined, null, 'true', 1].map(isWorkDeviceOn)).toEqual([true, false, false, false, false, false]);
  });

  it('labels the source account only when on, and keeps an account already named', () => {
    expect(withWorkDeviceSource(false, undefined)).toBeUndefined();
    expect(withWorkDeviceSource(false, { deviceId: 'd' })).toEqual({ deviceId: 'd' });
    expect(withWorkDeviceSource(true, undefined)).toEqual({ account: 'work' });
    const source = { deviceId: 'd' };
    expect(withWorkDeviceSource(true, source)).toEqual({ deviceId: 'd', account: 'work' });
    expect(source).toEqual({ deviceId: 'd' });
    expect(withWorkDeviceSource(true, { account: 'x' })).toEqual({ account: 'x' });
  });
});
