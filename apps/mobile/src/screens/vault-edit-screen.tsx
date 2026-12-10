import { useEffect, useState } from 'react';
import { useLocalSearchParams, useRouter } from 'expo-router';
import type { SaveSphereVaultItemType } from '@dude-devtools/contracts/hub';
import { VAULT_FIELD_SPECS, VAULT_TYPES, VAULT_TYPE_LABEL, type VaultDraft } from '../savesphere/vault/model';
import { useVault } from '../savesphere/vault/use-vault';
import { useWorkbench } from '../state/workbench-provider';
import { Button, Field, Label, Screen, Section } from '../ui/primitives';
import { VaultStatusLine } from '../ui/savesphere-parts';

/**
 * Create or edit a vault item (Milestone 884, PD-176: whole encrypted records, last writer wins). An edit sends only what changed, with the revision it started from; the Hub
 * answers `superseded` when the item had moved on, and the next screen says so. A masked field is empty here: leave it empty to keep the stored value, type to replace it.
 * The draft lives in this screen's state only and is dropped when the vault locks (the screen leaves).
 */
export function VaultEditScreen() {
  const { id, type } = useLocalSearchParams<{ id?: string; type?: string }>();
  const router = useRouter();
  const { theme } = useWorkbench();
  const { vault, view } = useVault();
  const [draft, setDraft] = useState<VaultDraft | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string>();
  const unlocked = view?.state === 'unlocked';

  useEffect(() => {
    if (!unlocked || vault === null || draft !== null) return;
    if (id) { if (view?.item?.id === id && view.item.viewingRevision === null) setDraft(vault.startEdit()); else if (view?.item?.id !== id) void vault.openItem(id); return; }
    const wanted = VAULT_TYPES.find(entry => entry === type);
    setDraft(vault.startCreate(wanted ?? 'credential'));
  }, [vault, unlocked, id, type, draft, view?.item?.id, view?.item?.viewingRevision]);
  useEffect(() => { if (view !== null && !unlocked) { setDraft(null); router.dismissTo('/vault'); } }, [view, unlocked, router]);
  useEffect(() => () => { setDraft(null); }, []);

  if (vault === null || view === null || !unlocked) return <Screen><Label muted>The vault is locked.</Label></Screen>;
  if (draft === null) return <Screen><Label muted accessibilityLiveRegion="polite">Opening…</Label></Screen>;
  const creating = draft.id === null;
  const setType = (next: SaveSphereVaultItemType) => setDraft(current => (current === null ? current : { ...current, type: next, fields: {} }));
  const save = async () => {
    if (busy) return;
    setBusy(true); setProblem(undefined);
    try {
      const result = await vault.saveDraft(draft);
      if (!result.ok) { setProblem(result.message); return; }
      setDraft(null);
      if (creating && result.id !== undefined) router.replace(`/vault/item/${encodeURIComponent(result.id)}`); else router.back();
    } finally { setBusy(false); }
  };
  return <Screen>
    <Section title={creating ? `New ${VAULT_TYPE_LABEL[draft.type].toLowerCase()}` : `Edit ${VAULT_TYPE_LABEL[draft.type].toLowerCase()}`}>
      {creating && <>
        <Label muted>Type</Label>
        {VAULT_TYPES.map(entry => <Button key={entry} title={VAULT_TYPE_LABEL[entry]} selected={draft.type === entry} onPress={() => setType(entry)} />)}
      </>}
      <Field label="Title" testID="vault-edit-title" value={draft.title} onChangeText={title => setDraft({ ...draft, title })} autoCapitalize="sentences" maxLength={1000} />
      {VAULT_FIELD_SPECS[draft.type].map(spec => <Field key={`${draft.type}-${spec.name}`} label={spec.label} testID={`vault-edit-${spec.name}`} value={draft.fields[spec.name] ?? ''}
        onChangeText={value => setDraft({ ...draft, fields: { ...draft.fields, [spec.name]: value } })} secureTextEntry={spec.secret} multiline={spec.multiline} autoCapitalize="none" autoCorrect={false} autoComplete="off" importantForAutofill="no"
        placeholder={spec.secret && !creating ? 'Leave empty to keep the stored value' : undefined} style={spec.multiline ? { minHeight: 120, textAlignVertical: 'top' } : undefined} />)}
      {problem !== undefined && <Label accessibilityRole="alert" style={{ color: theme.status.error }}>! {problem}</Label>}
      <VaultStatusLine notice={view.notice} announcement="" />
      <Button testID="vault-edit-save" title={busy ? 'Saving…' : 'Save'} selected disabled={busy} onPress={() => { void save(); }} />
      <Button title="Cancel" disabled={busy} onPress={() => router.back()} />
    </Section>
  </Screen>;
}
