import { useEffect, useState } from 'react';
import { View } from 'react-native';
import { useRouter } from 'expo-router';
import { useVault } from '../savesphere/vault/use-vault';
import { useWorkbench } from '../state/workbench-provider';
import { Button, Field, Label, Screen, Section } from '../ui/primitives';
import { VaultStatusLine } from '../ui/savesphere-parts';

/**
 * The password prompt (Milestone 884, PD-177). The owner password is typed here and sent once to your Hub to mint a short-lived vault key. This is a phishing-style surface (a
 * hostile overlay can imitate it), so the screen says so, and it opens only from the Vault screen's own Unlock button: if it is reached any other way the controller is not in
 * the `password-prompt` state and the screen leaves. The typed text is copied to a local variable and the field is cleared BEFORE the call; it is never stored or logged.
 */
export function VaultUnlockScreen() {
  const { theme } = useWorkbench();
  const router = useRouter();
  const { vault, view } = useVault();
  const [password, setPassword] = useState('');
  const state = view?.state;

  useEffect(() => {
    if (view === null) return;
    if (state === 'unlocked') router.replace('/vault');
    else if (state !== 'password-prompt' && state !== 'unlocking') { setPassword(''); router.replace('/vault'); }
  }, [view, state, router]);
  useEffect(() => () => { setPassword(''); }, []);

  if (vault === null || view === null) return <Screen><Label muted>The vault is not available in this build.</Label></Screen>;
  const busy = state === 'unlocking';
  const submit = async () => {
    if (busy || password === '') return;
    const typed = password;
    setPassword('');
    await vault.unlock(typed);
  };
  return <Screen>
    <Section title="Unlock the vault">
      <View accessible accessibilityRole="alert" style={{ borderWidth: 1, borderColor: theme.status.warning, borderRadius: theme.metrics.radius, padding: theme.metrics.spaceNormal, gap: theme.metrics.spaceMicro }}>
        <Label style={{ fontWeight: '700' }} testID="vault-phishing-notice">Only enter your password here if you opened this screen yourself in DUDE-DevTools.</Label>
        <Label muted>DUDE-DevTools never asks for it from a notification, a link, a message or another app. If you did not just tap Unlock vault, go back.</Label>
      </View>
      <Label>Enter the password of your Hub. It is sent to your Hub once, is not saved on this phone, and your Hub answers with a vault key that lasts a few minutes.</Label>
      <Field label="Hub password" testID="vault-password" value={password} onChangeText={setPassword} secureTextEntry autoCapitalize="none" autoCorrect={false} autoComplete="off" importantForAutofill="no" spellCheck={false} contextMenuHidden editable={!busy} onSubmitEditing={() => { void submit(); }} returnKeyType="go" />
      <VaultStatusLine notice={view.notice} announcement={view.announcement} />
      <Button testID="vault-unlock-submit" title={busy ? 'Unlocking…' : 'Unlock'} selected disabled={busy || password === ''} onPress={() => { void submit(); }} />
      <Button testID="vault-unlock-cancel" title="Cancel" disabled={busy} onPress={() => { vault.cancelPrompt(); router.back(); }} />
    </Section>
  </Screen>;
}
