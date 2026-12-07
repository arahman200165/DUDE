import { useEffect, useRef, useState } from 'react';
import { FlatList, View } from 'react-native';
import { useRouter } from 'expo-router';
import { VAULT_TYPES, VAULT_TYPE_LABEL, unavailableText } from '../savesphere/vault/model';
import { useVault } from '../savesphere/vault/use-vault';
import { useWorkbench } from '../state/workbench-provider';
import { Button, Field, Label } from '../ui/primitives';
import { VaultRow, VaultStatusLine } from '../ui/savesphere-parts';

const SEARCH_DEBOUNCE_MS = 300;

/**
 * The vault entry on Android (Milestone 884, PD-177). Unavailable (no Hub, SaveSphere off, Hub unreachable, no vault yet): one explanatory line, no prompt. Locked: an explicit
 * Unlock button (the only way to the password prompt: a link or another app cannot open it). Unlocked: titles and types only, search, the trash view, new items and Lock.
 * Nothing on this screen is read from or written to the device: it renders the controller's in-memory view.
 */
export function VaultScreen() {
  const { theme } = useWorkbench();
  const router = useRouter();
  const { vault, view } = useVault();
  const [text, setText] = useState('');
  const first = useRef(true);
  const unlocked = view?.state === 'unlocked';

  useEffect(() => { void vault?.probe(); }, [vault, view?.state]);
  useEffect(() => { if (unlocked) void vault?.loadItems(); }, [vault, unlocked]);
  useEffect(() => {
    if (!unlocked || vault === null) return undefined;
    if (first.current) { first.current = false; return undefined; }
    const timer = setTimeout(() => { void vault.search(text); }, SEARCH_DEBOUNCE_MS);
    return () => { clearTimeout(timer); };
  }, [vault, unlocked, text]);
  useEffect(() => { if (!unlocked) setText(''); }, [unlocked]);

  const padded = { padding: theme.metrics.spacePanel, gap: theme.metrics.spaceNormal };
  if (vault === null || view === null) return <View style={[{ flex: 1, backgroundColor: theme.colors.bg }, padded]}><Label muted>The vault is not available in this build.</Label></View>;
  if (view.state === 'unavailable') {
    return <View style={[{ flex: 1, backgroundColor: theme.colors.bg }, padded]}>
      <Label style={{ fontWeight: '700' }} accessibilityRole="header">Vault unavailable</Label>
      <Label testID="vault-unavailable">{view.reason === null ? 'The vault is unavailable.' : unavailableText(view.reason)}</Label>
      {view.reason === 'offline' && <Button title="Try again" onPress={() => { void vault.probe(); }} />}
    </View>;
  }
  if (!unlocked) {
    return <View style={[{ flex: 1, backgroundColor: theme.colors.bg }, padded]}>
      <Label style={{ fontWeight: '700' }} accessibilityRole="header" testID="vault-locked">Vault is locked</Label>
      <Label>Secure notes, credentials and ID records stay encrypted on your Hub. Nothing from the vault is stored on this phone, and unlocking asks for your password again.</Label>
      <VaultStatusLine notice={view.notice} announcement={view.announcement} />
      <Button testID="vault-unlock-open" title="Unlock vault" selected hint="Opens the password prompt" disabled={view.state === 'unlocking'} onPress={() => { if (vault.openPrompt() || vault.view().state === 'password-prompt') router.push('/vault/unlock'); }} />
    </View>;
  }

  const header = <View style={[padded, { paddingBottom: theme.metrics.spaceNormal }]}>
    <Label style={{ fontWeight: '700' }} accessibilityRole="header" testID="vault-unlocked">Vault unlocked</Label>
    {view.expiresAt !== null && <Label muted>This session ends at {new Date(view.expiresAt).toLocaleTimeString()} and the vault then locks itself.</Label>}
    <VaultStatusLine notice={view.notice} announcement={view.announcement} />
    <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: theme.metrics.spaceNormal }}>
      <Button testID="vault-lock" title="Lock on this phone" onPress={() => { void vault.lock(); }} />
      <Button testID="vault-lock-hub" title="Lock on the Hub too" hint="Locks the vault for every device" onPress={() => { void vault.lock({ remote: true }); }} />
    </View>
    <Field label="Search the vault" value={text} onChangeText={setText} autoCorrect={false} autoCapitalize="none" autoComplete="off" importantForAutofill="no" placeholder="Titles and plain fields; passwords and numbers are never searched" returnKeyType="search" />
    <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: theme.metrics.spaceNormal }}>
      <Button title="Items" selected={view.listMode !== 'trash'} onPress={() => { setText(''); void vault.loadItems(); }} />
      <Button title="Trash" selected={view.listMode === 'trash'} onPress={() => { setText(''); void vault.loadItems({ trashed: true }); }} />
    </View>
    <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: theme.metrics.spaceNormal }}>
      {VAULT_TYPES.map(type => <Button key={type} testID={`vault-new-${type}`} title={`New ${VAULT_TYPE_LABEL[type].toLowerCase()}`} onPress={() => router.push({ pathname: '/vault/edit', params: { type } })} />)}
    </View>
  </View>;
  return <FlatList data={view.items} keyExtractor={row => row.id} ListHeaderComponent={header} keyboardShouldPersistTaps="handled" style={{ backgroundColor: theme.colors.bg }}
    renderItem={({ item }) => <VaultRow row={item} onPress={() => router.push(`/vault/item/${encodeURIComponent(item.id)}`)} />}
    ListEmptyComponent={<View style={padded}><Label muted>{view.listMode === 'trash' ? 'The trash is empty.' : view.listMode === 'search' ? 'Nothing matches.' : 'The vault has no items yet. Add one with the buttons above.'}</Label></View>} />;
}
