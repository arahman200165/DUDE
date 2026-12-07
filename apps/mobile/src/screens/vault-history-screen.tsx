import { useEffect, useState } from 'react';
import { useLocalSearchParams, useRouter } from 'expo-router';
import type { VaultRevisionRow } from '../savesphere/vault/model';
import { useVault } from '../savesphere/vault/use-vault';
import { Button, Label, Screen, Section } from '../ui/primitives';
import { VaultStatusLine } from '../ui/savesphere-parts';

/** The bounded revision list of one vault item (about ten earlier versions; PD-176). Opening one is read-only. */
export function VaultHistoryScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const router = useRouter();
  const { vault, view } = useVault();
  const [rows, setRows] = useState<readonly VaultRevisionRow[] | null>(null);
  const unlocked = view?.state === 'unlocked';

  useEffect(() => {
    if (!unlocked || vault === null || !id) return undefined;
    let active = true;
    void vault.listRevisions(id).then(result => { if (active && result.ok) setRows(result.value); });
    return () => { active = false; };
  }, [vault, unlocked, id]);
  useEffect(() => { if (view !== null && !unlocked) { setRows(null); router.dismissTo('/vault'); } }, [view, unlocked, router]);

  if (vault === null || view === null || !unlocked) return <Screen><Label muted>The vault is locked.</Label></Screen>;
  return <Screen>
    <Section title="Earlier versions">
      <VaultStatusLine notice={view.notice} announcement="" />
      {rows === null && <Label muted accessibilityLiveRegion="polite">Loading…</Label>}
      {rows !== null && rows.length === 0 && <Label muted>This item has no earlier versions.</Label>}
      {rows?.map(row => <Button key={row.revision} title={`Version ${row.revision}, ${row.createdAt.slice(0, 16).replace('T', ' ')}`} hint="Opens it read-only" onPress={() => router.push({ pathname: '/vault/item/[id]', params: { id: id!, revision: String(row.revision) } })} />)}
    </Section>
  </Screen>;
}
