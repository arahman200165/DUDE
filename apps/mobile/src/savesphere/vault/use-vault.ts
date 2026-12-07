import { useEffect, useSyncExternalStore } from 'react';
import { AppState } from 'react-native';
import { useWorkbench } from '../../state/workbench-provider';
import { useSaveSphere } from '../use-savesphere';
import type { VaultController } from './controller';
import type { VaultView } from './model';

const NO_SUBSCRIBE = (): (() => void) => () => undefined;

/** The vault controller and its current view (null in the memory facade, where there is no SaveSphere runtime). Re-renders on every change. */
export function useVault(): { readonly vault: VaultController | null; readonly view: VaultView | null } {
  const vault = useWorkbench().saveSphere?.vault ?? null;
  const view = useSyncExternalStore(vault === null ? NO_SUBSCRIBE : vault.subscribe, () => vault?.view() ?? null);
  return { vault, view };
}

/**
 * Mounted once at the app root. It tells the controller whether SaveSphere is on for this phone (the Hub gates the vault on the device's category report) and locks the vault
 * whenever the app leaves the foreground, wherever the owner has navigated to.
 */
export function useVaultLifecycle(): void {
  const vault = useWorkbench().saveSphere?.vault ?? null;
  const { visible } = useSaveSphere();
  useEffect(() => { vault?.setAvailability({ enrolled: visible }); }, [vault, visible]);
  useEffect(() => {
    if (vault === null) return undefined;
    const subscription = AppState.addEventListener('change', (next) => { vault.handleAppState(next); });
    return () => { subscription.remove(); };
  }, [vault]);
}
