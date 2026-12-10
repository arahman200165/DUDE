import { useRouter } from 'expo-router';
import { Pressable, View } from 'react-native';
import { TOOL_METADATA } from '@dude-devtools/tool-registry';
import { CATEGORY_METADATA, TOOL_CATEGORIES } from '@dude-devtools/shared-types/shared/models/tool-category.model';
import { useWorkbench } from '../../src/state/workbench-provider';
import { ActionButton, Button, Label, Screen, Section } from '../../src/ui/primitives';
import { FavoriteList } from '../../src/ui/favorite-list';
import { ConnectionStatus } from '../../src/ui/connection-status';
import { ToolRow } from '../../src/ui/tool-row';
import { TOOL_BY_ID } from '../../src/registry/discovery';
import { useRecents } from '../../src/tools-host/use-recents';

export default function HomeScreen() {
  const router = useRouter();
  const { snapshot, actions, theme } = useWorkbench();
  const { recents } = useRecents();
  const recentTools = recents.flatMap(id => TOOL_BY_ID.get(id) ?? []);
  const favorites = [...snapshot.favorites].sort((a, b) => a.order - b.order).slice(0, 6);
  return <Screen>
    <Section title="This workbench"><ConnectionStatus />
      <Button title={snapshot.connection.kind === 'standalone' ? 'Connect to your Hub' : 'Environment & Hub'} onPress={() => router.push('/settings/connection')} />
      {snapshot.sync.phase === 'needs-consent' && <Button title="Review first sync and category consent" onPress={() => router.push('/settings/sync')} />}
      {snapshot.connection.kind !== 'standalone' && <Button title="Synchronization" onPress={() => router.push('/settings/sync')} />}
      {snapshot.capabilities.sync && <ActionButton title="Sync now" onPress={() => actions.syncNow()} />}
      {snapshot.capabilities.recover && <ActionButton title="Retry connection or recover registration" onPress={() => actions.recover()} />}
      {(snapshot.capabilities.recover || !!snapshot.recovery?.archives.length) && <Button title="Recovery and cached environments" onPress={() => router.push('/settings/recovery')} />}
    </Section>
    {recentTools.length > 0 && <Section title="Recent"><View>{recentTools.map(tool => <ToolRow key={tool.id} tool={tool} />)}</View></Section>}
    <Section title="Favorites"><FavoriteList items={favorites} /><Button title="All favorites" onPress={() => router.navigate('/(tabs)/favorites')} /></Section>
    <Section title="Browse by category"><View>{TOOL_CATEGORIES.map(category => {
      const count = TOOL_METADATA.filter(tool => tool.category === category).length;
      return <Pressable key={category} accessibilityRole="button" accessibilityLabel={`${CATEGORY_METADATA[category].label}, ${count} tools`} onPress={() => router.navigate({ pathname: '/(tabs)/tools', params: { category } })} style={({ pressed }) => ({ minHeight: theme.metrics.touchMin, justifyContent: 'center', paddingVertical: theme.metrics.spaceNormal, borderBottomWidth: 1, borderBottomColor: theme.colors.border, backgroundColor: pressed ? theme.colors.panelElevated : theme.colors.bg })}>
        <Label style={{ color: theme.categories[category].color }}>▦ {CATEGORY_METADATA[category].label} · {count}</Label>
      </Pressable>;
    })}</View></Section>
    <Label muted>Browse the full registry. Tools with a mobile screen run on this device; the rest are listed with the reason they are desktop or web only.</Label>
  </Screen>;
}
