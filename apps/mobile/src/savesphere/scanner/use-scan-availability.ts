import { useEffect, useState } from 'react';
import { CHECKING, scanControls, type ScanAvailability } from './model';
import { scanAvailability } from './scanner-native';

/** The scanner's availability on this device (asked once per process) and what it means for the buttons and the settings line. Never throws. */
export function useScanAvailability(): { readonly availability: ScanAvailability; readonly showButtons: boolean; readonly settingsLine: string | null } {
  const [availability, setAvailability] = useState<ScanAvailability>(CHECKING);
  useEffect(() => {
    let active = true;
    void scanAvailability().then(value => { if (active) setAvailability(value); }, () => { if (active) setAvailability({ state: 'unavailable', reason: 'scanner-failed' }); });
    return () => { active = false; };
  }, []);
  return { availability, ...scanControls(availability) };
}
