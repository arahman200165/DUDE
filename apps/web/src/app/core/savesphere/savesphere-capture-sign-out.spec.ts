import { describe, expect, it } from 'vitest';
import {
  CAPTURE_EXPORT_FAILED_MESSAGE, CAPTURE_QUEUE_DISCARD_CONSEQUENCE_CLASS, CLOSED_CAPTURE_QUEUE_PROMPT, describeDiscardConsent, describePromptTitle, describeSignInNotice, describeUnsent,
  describeUnsentStates, reduceCaptureQueuePrompt, summarizeCaptureQueue, type CaptureQueuePromptEvent, type CaptureQueuePromptState,
} from './savesphere-capture-sign-out';

const summary = (waiting: number, failed: number) => summarizeCaptureQueue([...Array.from({ length: waiting }, () => ({ state: 'locally-saved' as const })), ...Array.from({ length: failed }, () => ({ state: 'failed' as const }))]);

function run(events: readonly CaptureQueuePromptEvent[], from: CaptureQueuePromptState = CLOSED_CAPTURE_QUEUE_PROMPT) {
  let state = from;
  const outcomes: string[] = [];
  for (const event of events) {
    const next = reduceCaptureQueuePrompt(state, event);
    state = next.state;
    outcomes.push(next.outcome);
  }
  return { state, outcomes };
}

describe('capture queue prompt sentences', () => {
  it('counts the queue and its states', () => {
    expect(summary(2, 1)).toEqual({ count: 3, waiting: 2, failed: 1 });
    expect(describeUnsent(summary(2, 1))).toBe("3 captures haven't uploaded yet");
    expect(describeUnsent(summary(1, 0))).toBe("1 capture hasn't uploaded yet");
    expect(describeUnsentStates(summary(2, 1))).toBe('2 waiting to upload, 1 failed');
    expect(describeUnsentStates(summary(0, 2))).toBe('2 failed');
    expect(describeUnsentStates(summary(1, 0))).toBe('1 waiting to upload');
  });

  it('words the sign-in notice, the consent line and the other-owner title from a count only', () => {
    expect(describeSignInNotice(1)).toBe('Sign in to upload 1 capture waiting in this browser.');
    expect(describeSignInNotice(4)).toBe('Sign in to upload 4 captures waiting in this browser.');
    expect(describeDiscardConsent(summary(2, 0), 'sign-out')).toContain('2 captures');
    expect(describeDiscardConsent(summary(2, 0), 'sign-out')).toContain('cannot be recovered');
    expect(describeDiscardConsent(summary(1, 0), 'other-owner')).toContain('other account');
    expect(describePromptTitle('sign-out', summary(3, 0))).toBe("3 captures haven't uploaded yet");
    expect(describePromptTitle('other-owner', summary(2, 0))).toContain('from another account are waiting');
  });

  it('is tagged database-write (the queue is stored user data deleted from this browser)', () => {
    expect([...CAPTURE_QUEUE_DISCARD_CONSEQUENCE_CLASS]).toEqual(['database-write']);
  });
});

describe('reduceCaptureQueuePrompt', () => {
  const open = (kind: 'sign-out' | 'other-owner' = 'sign-out', s = summary(2, 1)): CaptureQueuePromptEvent => ({ type: 'open', kind, summary: s });

  it('does not open for an empty queue', () => {
    expect(run([open('sign-out', summary(0, 0))])).toEqual({ state: CLOSED_CAPTURE_QUEUE_PROMPT, outcomes: ['none'] });
  });

  it('opens as a preview with nothing ticked and nothing decided', () => {
    const { state, outcomes } = run([open()]);
    expect(outcomes).toEqual(['none']);
    expect(state).toMatchObject({ type: 'warning', kind: 'sign-out', consent: false, exporting: false, exported: false, error: null });
  });

  it('never discards without the consent line', () => {
    expect(run([open(), { type: 'confirm' }]).outcomes).toEqual(['none', 'none']);
    expect(run([open(), { type: 'confirm' }]).state.type).toBe('warning');
  });

  it('discards only from confirm after consent, and closes', () => {
    const { state, outcomes } = run([open(), { type: 'consent', value: true }, { type: 'confirm' }]);
    expect(outcomes).toEqual(['none', 'none', 'discard']);
    expect(state).toEqual(CLOSED_CAPTURE_QUEUE_PROMPT);
  });

  it('un-ticking the consent line disarms the confirm again', () => {
    expect(run([open(), { type: 'consent', value: true }, { type: 'consent', value: false }, { type: 'confirm' }]).outcomes.at(-1)).toBe('none');
  });

  it('does not confirm while an export is running', () => {
    expect(run([open(), { type: 'consent', value: true }, { type: 'export-start' }, { type: 'confirm' }]).outcomes.at(-1)).toBe('none');
  });

  it('cancel closes without a discard from any point, even after consent', () => {
    const { state, outcomes } = run([open(), { type: 'consent', value: true }, { type: 'cancel' }]);
    expect(outcomes.at(-1)).toBe('cancel');
    expect(state).toEqual(CLOSED_CAPTURE_QUEUE_PROMPT);
  });

  it('exporting never discards and never closes; a failure is a fixed sentence', () => {
    const exported = run([open(), { type: 'export-start' }, { type: 'export-done' }]);
    expect(exported.outcomes).toEqual(['none', 'none', 'none']);
    expect(exported.state).toMatchObject({ type: 'warning', exporting: false, exported: true });
    const failed = run([open(), { type: 'export-start' }, { type: 'export-failed' }]);
    expect(failed.state).toMatchObject({ type: 'warning', exporting: false, error: CAPTURE_EXPORT_FAILED_MESSAGE });
  });

  it('ignores events while closed, and never replaces an open prompt', () => {
    expect(run([{ type: 'confirm' }, { type: 'consent', value: true }, { type: 'cancel' }]).outcomes).toEqual(['none', 'none', 'none']);
    const first = run([open('sign-out', summary(1, 0))]).state;
    const second = reduceCaptureQueuePrompt(first, open('other-owner', summary(5, 0)));
    expect(second.state).toBe(first);
  });
});
