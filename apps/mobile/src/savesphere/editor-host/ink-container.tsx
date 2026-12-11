import { createElement, type ComponentType, type ReactNode } from 'react';
import { View, type StyleProp, type ViewStyle } from 'react-native';
import { requireNativeViewManager, requireOptionalNativeModule } from 'expo-modules-core';
import type { InkNativeHandoff, NativeEraserEvent, NativeStrokeEvent } from './controller';
import type { NativeInkProps } from './ink-palette';
import type { HandwritingNative } from './handwriting';

/**
 * The adapter for the Android ink module (`dude-devtools-ink`, 32-SS4, Milestone 971, PD-222): the one place that names the native module and view, so the screen and the controller stay free of
 * it and a unit test can stand in for it. `InkContainer` is the native container (`DudeInkContainerView`: it hosts the editor WebView as its child and overlays the `androidx.ink` wet layer);
 * where the module is not in the build (Expo Go, a test renderer, a build made before the module existed) it renders a plain `View`, and `inkHandoff()` is undefined, so the pen stays plain input.
 */
const MODULE = 'DudeDevToolsInk';
const VIEW = 'DudeInkContainerView';

interface NativeInkModule {
  ack(strokeId: string): Promise<void> | void;
  cancel(strokeId: string): Promise<void> | void;
  setConsent(word: string): Promise<unknown> | unknown;
  recognizerStatus(): Promise<unknown>;
  downloadModel(): Promise<unknown>;
  recognize(strokeSetJson: string): Promise<unknown>;
}

export interface InkContainerProps extends NativeInkProps {
  readonly onStrokeFinished: (event: NativeStrokeEvent) => void;
  readonly onStrokeCancelled: (strokeId: unknown) => void;
  readonly onEraserGesture: (event: NativeEraserEvent) => void;
  readonly style?: StyleProp<ViewStyle>;
  readonly children?: ReactNode;
}

interface NativeEvents<T> { readonly nativeEvent: T }
type NativeViewProps = NativeInkProps & {
  readonly onStrokeFinished: (event: NativeEvents<NativeStrokeEvent>) => void;
  readonly onStrokeCancelled: (event: NativeEvents<{ readonly strokeId?: unknown }>) => void;
  readonly onEraserGesture: (event: NativeEvents<NativeEraserEvent>) => void;
  readonly style?: StyleProp<ViewStyle>;
  readonly children?: ReactNode;
};

let nativeModule: NativeInkModule | null | undefined;
let nativeView: ComponentType<NativeViewProps> | null | undefined;

const moduleOrNull = (): NativeInkModule | null => {
  if (nativeModule === undefined) {
    try { nativeModule = requireOptionalNativeModule<NativeInkModule>(MODULE); } catch { nativeModule = null; }
  }
  return nativeModule;
};

const viewOrNull = (): ComponentType<NativeViewProps> | null => {
  if (nativeView === undefined) {
    try { nativeView = moduleOrNull() === null ? null : requireNativeViewManager<NativeViewProps>(MODULE, VIEW); } catch { nativeView = null; }
  }
  return nativeView;
};

/** Whether this build has the ink module. */
export const inkNativeAvailable = (): boolean => viewOrNull() !== null;

/** `ack` and `cancel` of the native module, or undefined without it. Both swallow the native rejection: the wet copy is then already gone (the view was destroyed). */
export function inkHandoff(): InkNativeHandoff | undefined {
  const module = moduleOrNull();
  if (module === null || viewOrNull() === null) return undefined;
  const call = (name: 'ack' | 'cancel', strokeId: string): void => {
    try { void Promise.resolve(module[name](strokeId)).catch(() => undefined); } catch { /* the wet copy is already gone */ }
  };
  return { ack: id => call('ack', id), cancel: id => call('cancel', id) };
}

/** The handwriting functions of the native module (ML Kit Digital Ink, Milestone 973), or null without it. The module refuses everything until `setConsent('accepted')`. */
export function handwritingNative(): HandwritingNative | null {
  const module = moduleOrNull();
  if (module === null || typeof module.recognize !== 'function') return null;
  return {
    setConsent: word => module.setConsent(word),
    recognizerStatus: () => Promise.resolve(module.recognizerStatus()),
    downloadModel: () => Promise.resolve(module.downloadModel()),
    recognize: json => Promise.resolve(module.recognize(json)),
  };
}

/** The native container around its children, or a plain `View` without the module. */
export function InkContainer({ onStrokeFinished, onStrokeCancelled, onEraserGesture, style, children, ...native }: InkContainerProps) {
  const View_ = viewOrNull();
  if (View_ === null) return createElement(View, { style }, children);
  return createElement(View_, {
    ...native,
    style,
    onStrokeFinished: event => onStrokeFinished(event.nativeEvent),
    onStrokeCancelled: event => onStrokeCancelled(event.nativeEvent?.strokeId),
    onEraserGesture: event => onEraserGesture(event.nativeEvent),
  }, children);
}
