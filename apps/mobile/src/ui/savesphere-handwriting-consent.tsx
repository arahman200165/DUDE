import { useState } from 'react';
import { Modal, View } from 'react-native';
import { HANDWRITING_MODEL_PROVIDER, HANDWRITING_MODEL_SIZE_TEXT } from '../savesphere/editor-host/handwriting';
import { useWorkbench } from '../state/workbench-provider';
import { Button, Label } from './primitives';

/**
 * The one-time prompt before the handwriting model is downloaded (Milestone 973, PD-224, PD-235). It names Google and the size, says what happens on each answer, and does nothing until a
 * button is pressed: Back dismisses it without a decision (it asks again next time). Accept and Decline are `HandwritingService.accept` and `decline`.
 */
export function SaveSphereHandwritingConsent({ visible, onAccept, onDecline, onDismiss }: {
  readonly visible: boolean;
  readonly onAccept: () => Promise<void>;
  readonly onDecline: () => Promise<void>;
  readonly onDismiss: () => void;
}) {
  const { theme } = useWorkbench();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const answer = (run: () => Promise<void>): void => {
    setBusy(true);
    setFailed(false);
    void run().catch(() => setFailed(true)).finally(() => setBusy(false));
  };
  return <Modal visible={visible} transparent animationType={theme.reducedMotion ? 'none' : 'fade'} onRequestClose={onDismiss} statusBarTranslucent navigationBarTranslucent>
    <View style={{ flex: 1, justifyContent: 'center', padding: theme.metrics.spacePanel, backgroundColor: theme.colors.scrim }}>
      <View accessibilityViewIsModal accessibilityLabel="Read your handwriting" style={{
        gap: theme.metrics.spaceMajor, padding: theme.metrics.spacePanel, backgroundColor: theme.colors.panelElevated, borderRadius: theme.metrics.radius * 2, borderWidth: 1, borderColor: theme.colors.border,
      }}>
        <Label accessibilityRole="header" style={{ fontWeight: '700' }}>Make your handwriting searchable?</Label>
        <Label>
          To read your handwriting on this phone, DUDE uses {HANDWRITING_MODEL_PROVIDER}. It downloads its English handwriting model from Google once ({HANDWRITING_MODEL_SIZE_TEXT}). After that,
          your handwriting is read on this phone and is not sent to Google.
        </Label>
        <Label muted>If you decline, nothing is downloaded and your Hub reads your handwriting instead. You can still write.</Label>
        {failed && <Label accessibilityRole="alert" accessibilityLiveRegion="assertive">Your choice could not be saved. Try again.</Label>}
        <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: theme.metrics.spaceNormal }}>
          <Button testID="handwriting-accept" title="Download the model" disabled={busy} onPress={() => answer(onAccept)} hint={`Downloads ${HANDWRITING_MODEL_SIZE_TEXT} from Google once`} />
          <Button testID="handwriting-decline" title="No thanks" disabled={busy} onPress={() => answer(onDecline)} hint="Nothing is downloaded; your Hub reads your handwriting" />
        </View>
      </View>
    </View>
  </Modal>;
}
