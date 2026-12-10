import { useEffect, useMemo } from 'react';
import { View } from 'react-native';
import type { JsonIndent, YamlDirection } from '@dude-devtools/tool-engine/tools/yaml-json/yaml-convert';
import { ErrorBanner, InputEditor, ModeSegment, OutputViewer, StatusPill, ToolScreen, hapticError, useToolPreference, utf8ByteLength } from '../../kit';
import { useOffThreadRun } from '../../kit/use-off-thread-run';
import { useWorkbench } from '../../state/workbench-provider';
import { useToolInput } from '../../tools-host/use-tool-input';
import { Button, Label } from '../../ui/primitives';
import {
  decodeDirection, decodeIndent, DIRECTIONS, flipDirection, indentId, INDENT_PREFIX, INDENTS, INPUT_TOO_LARGE, MAX_INPUT_BYTES, SAMPLES, toOutcome,
  type YamlOutcome,
} from './yaml-json-mobile';
import { convertTask } from './yaml-json-task';

const TOOL_ID = 'yaml-json';
const RUN_DELAY_MS = 150;
const INDENT_MODES = INDENTS.map(indent => ({ id: INDENT_PREFIX + indent.id, label: indent.label }));

/**
 * Same engine and persisted keys as the web tool (`direction`: yaml-to-json|json-to-yaml, `indent`: 2|4|'tab', used for the JSON
 * output). The input is session-only. Conversion always runs off the JS thread. Swap moves the output into the input and flips
 * the direction, like the web tool. The web split-pane ratio does not apply to the single-column layout.
 */
export default function YamlJsonScreen() {
  const { theme } = useWorkbench();
  const [stored, update] = useToolInput(TOOL_ID, { input: '' });
  const input = typeof stored.input === 'string' ? stored.input : '';
  const [direction, setDirection] = useToolPreference<YamlDirection>(TOOL_ID, 'direction', 'yaml-to-json', { decode: decodeDirection });
  const [indent, setIndent] = useToolPreference<JsonIndent>(TOOL_ID, 'indent', 2, { decode: decodeIndent });
  const empty = input === '';
  const oversize = !empty && utf8ByteLength(input) > MAX_INPUT_BYTES;
  const payload = useMemo(() => (empty || oversize ? null : { input, direction, indent }), [empty, oversize, input, direction, indent]);
  const { result, error, busy } = useOffThreadRun(convertTask, payload, { debounceMs: RUN_DELAY_MS, fallbackError: 'Could not convert this input.' });
  const outcome = useMemo<YamlOutcome | null>(
    () => empty ? null : oversize ? { ok: false, error: INPUT_TOO_LARGE } : error !== null ? { ok: false, error } : result ? toOutcome(result) : null,
    [empty, oversize, error, result],
  );

  useEffect(() => { if (outcome && !outcome.ok) void hapticError(); }, [outcome]);

  const swapText = outcome?.ok && !busy ? outcome.output : null;
  const toYaml = direction === 'json-to-yaml';

  return <ToolScreen
    input={<View style={{ gap: theme.metrics.spaceMajor }}>
      <ModeSegment label="Direction" modes={DIRECTIONS} value={direction} onChange={next => setDirection(next as YamlDirection)} />
      <InputEditor value={input} onChangeText={text => update({ input: text })} label={toYaml ? 'JSON' : 'YAML'}
        onSwap={() => { if (swapText !== null) { update({ input: swapText }); setDirection(flipDirection(direction)); } }} swapDisabled={swapText === null}
        extraActions={<Button testID="tool-input-sample" title="Sample" hint="Fills the input with an example" onPress={() => update({ input: SAMPLES[direction] })} />} />
    </View>}
    options={<View style={{ gap: theme.metrics.spaceNormal }}>
      {!toYaml && <>
        <Label style={{ fontWeight: '700' }}>JSON indent</Label>
        <ModeSegment label="JSON indent" modes={INDENT_MODES} value={INDENT_PREFIX + indentId(indent)} onChange={next => {
          const chosen = INDENTS.find(candidate => INDENT_PREFIX + candidate.id === next);
          if (chosen) setIndent(chosen.value);
        }} />
      </>}
      {busy && <StatusPill testID="tool-busy" tone="busy" label="Working" />}
    </View>}
    output={outcome && !outcome.ok
      ? <ErrorBanner message={outcome.error} />
      : <OutputViewer value={outcome?.ok ? outcome.output : ''} label={toYaml ? 'YAML' : 'JSON'} emptyText="Output appears here." shareTitle={toYaml ? 'YAML' : 'JSON'} />}
  />;
}
