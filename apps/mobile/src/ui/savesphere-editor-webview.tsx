import { useEffect, useRef, useState } from 'react';
import { ActivityIndicator, AppState, PixelRatio, View, useWindowDimensions } from 'react-native';
import { useNavigation } from 'expo-router';
import { WebView, type WebViewMessageEvent } from 'react-native-webview';
import { createEditorHostController, EDITOR_UNAVAILABLE_NOTICE, type EditorHostController, type EditorHostReplica, type EditorHostStatus, type EditorInkState, type OpenAttachmentResult } from '../savesphere/editor-host/controller';
import { InkContainer, inkHandoff, inkNativeAvailable } from '../savesphere/editor-host/ink-container';
import { INITIAL_PALETTE, nativeInkProps, paletteToolSettings, selectColour, selectPaper, selectTool, selectWidth, stopInking, type PaletteState } from '../savesphere/editor-host/ink-palette';
import { loadEditorHtml } from '../savesphere/editor-host/load-bundle';
import { WEBVIEW_SECURITY_PROPS, allowWebViewRequest, editorSource, webViewTextZoom } from '../savesphere/editor-host/security';
import { useWorkbench } from '../state/workbench-provider';
import { Button, Label } from './primitives';
import { SaveSphereInkPalette } from './savesphere-ink-palette';
import { toneColor } from './savesphere-parts';

/**
 * The SaveSphere note editor on Android (Milestone 881, PD-155, PD-173): the bundled Tiptap page in a locked-down WebView, with `createEditorHostController` as its storage. The
 * WebView gets only what `WEBVIEW_SECURITY_PROPS` allows and may navigate nowhere; every frame it posts goes to the controller, which stores updates in the replica. When the page
 * cannot load, errors, loses its render process or cannot open the note, `onUnavailable` fires and the screen shows the read-only text instead (PD-155).
 *
 * Ink (Milestone 971, PD-222): the WebView sits inside the native ink container (`InkContainer`, adapter `ink-container.tsx`), which draws the wet stroke over the ink block the page reported and
 * hands the finished stroke back through the controller; the palette above it chooses the tool. Without the native module (or while the note is read-only) there is no palette and the pen is plain input.
 */
export interface SaveSphereEditorWebViewProps {
  readonly itemId: string;
  readonly replica: EditorHostReplica;
  readonly openItem: (itemId: string, blockId?: string) => void;
  readonly openAttachment: (attachmentId: string) => Promise<OpenAttachmentResult>;
  /** The editor cannot be used for this note; `reason` is a `ReadOnlyReason` or a failure word (`init-failed`, `render-process-gone`, ...). */
  readonly onUnavailable: (reason: string) => void;
}

export function SaveSphereEditorWebView({ itemId, replica, openItem, openAttachment, onUnavailable }: SaveSphereEditorWebViewProps) {
  const { theme } = useWorkbench();
  const { height } = useWindowDimensions();
  const navigation = useNavigation();
  const webView = useRef<WebView>(null);
  const [html, setHtml] = useState<string | null>(null);
  const [controller, setController] = useState<EditorHostController | null>(null);
  const [status, setStatus] = useState<EditorHostStatus | null>(null);
  const [ink, setInk] = useState<EditorInkState | null>(null);
  const [palette, setPalette] = useState<PaletteState>(INITIAL_PALETTE);
  // The controller reads the theme foreground when it needs the wet colour for `auto`.
  const foreground = useRef(theme.colors.text);
  foreground.current = theme.colors.text;
  // The callbacks change identity on every render of the screen; the controller must not be rebuilt for that.
  const callbacks = useRef({ openItem, openAttachment, onUnavailable });
  callbacks.current = { openItem, openAttachment, onUnavailable };

  useEffect(() => {
    let active = true;
    loadEditorHtml().then(text => { if (active) setHtml(text); }).catch(() => { if (active) callbacks.current.onUnavailable('asset-load-failed'); });
    return () => { active = false; };
  }, []);

  useEffect(() => {
    const next = createEditorHostController({
      replica, itemId, snapshotTimeoutMs: 1500,
      post: frame => webView.current?.postMessage(frame),
      ink: inkHandoff(), foregroundHex: () => foreground.current,
      openItem: (id, block) => callbacks.current.openItem(id, block),
      openAttachment: id => callbacks.current.openAttachment(id),
      onStatus: value => {
        setStatus(value);
        if (value.phase === 'unavailable') callbacks.current.onUnavailable(value.unavailable ?? 'unavailable');
      },
    });
    setController(next);
    setStatus(next.status());
    return () => { next.dispose(); };
  }, [replica, itemId]);

  useEffect(() => {
    if (controller === null) return undefined;
    setInk(controller.ink());
    return controller.subscribeInk(setInk);
  }, [controller]);

  // The palette's choice reaches the editor (and the wet layer's brush) on every change, and again when the theme foreground changes (`auto` is drawn with it).
  useEffect(() => { controller?.setInkTool(paletteToolSettings(palette)); }, [controller, palette, theme.colors.text]);

  // Whatever the editor still holds in memory (at most the last 120 ms of typing) is flushed before the app leaves the foreground or the screen is left.
  useEffect(() => {
    if (controller === null) return undefined;
    const app = AppState.addEventListener('change', state => { if (state !== 'active') void controller.requestSnapshot(); });
    let leaving = false;
    const stop = navigation.addListener('beforeRemove', event => {
      const current = controller.status();
      if (leaving || current.phase !== 'open' || !current.editable) return;
      event.preventDefault();
      leaving = true;
      void controller.requestSnapshot().finally(() => navigation.dispatch(event.data.action));
    });
    return () => { app.remove(); stop(); };
  }, [controller, navigation]);

  const banner = status?.banner ?? null;
  return <View style={{ gap: theme.metrics.spaceNormal }}>
    {banner !== null && <View accessibilityRole="alert" accessibilityLiveRegion="assertive" style={{ gap: theme.metrics.spaceNormal }}>
      <Label style={{ color: toneColor(theme, banner.code === 'read-only' || banner.code === 'malformed-frame' ? 'warn' : 'error') }}>! {banner.message}</Label>
      {banner.blocking && controller !== null && <Button title="Discard the change and reload" onPress={() => { void controller.discard(); }} />}
    </View>}
    {status !== null && status.phase === 'open' && !status.editable && status.readOnlyReason !== null && banner === null &&
      <Label muted accessibilityLiveRegion="polite">{status.readOnlyReason === 'trashed' ? 'This note is in the trash. Restore it to edit.' : 'This note is read-only.'}</Label>}
    {controller !== null && status !== null && status.phase === 'open' && status.editable && inkNativeAvailable() && <SaveSphereInkPalette
      state={palette}
      onTool={tool => setPalette(state => selectTool(state, tool))}
      onStop={() => setPalette(stopInking)}
      onWidth={index => setPalette(state => selectWidth(state, index))}
      onColour={colour => setPalette(state => selectColour(state, colour))}
      onPaper={paper => { setPalette(state => selectPaper(state, paper)); controller.inkCommand('set-paper', paper); }}
      onCommand={command => controller.inkCommand(command)} />}
    <View accessibilityLabel="Note editor" style={{ height: Math.max(360, Math.round(height * 0.6)), backgroundColor: theme.colors.bg, borderWidth: 1, borderColor: theme.colors.border, borderRadius: theme.metrics.radius, overflow: 'hidden' }}>
      {html === null || controller === null
        ? <ActivityIndicator accessibilityLabel="Loading the editor" color={theme.colors.accent} style={{ flex: 1 }} />
        : <InkContainer
          {...nativeInkProps(ink ?? controller.ink(), PixelRatio.get())}
          onStrokeFinished={event => controller.nativeStrokeFinished(event)}
          onStrokeCancelled={strokeId => controller.nativeStrokeCancelled(strokeId)}
          onEraserGesture={event => controller.nativeEraserGesture(event)}
          style={{ flex: 1 }}>
          <WebView
            ref={webView}
            {...WEBVIEW_SECURITY_PROPS}
            source={editorSource(html)}
            textZoom={webViewTextZoom(PixelRatio.getFontScale())}
            nestedScrollEnabled
            style={{ flex: 1, backgroundColor: theme.colors.bg }}
            onShouldStartLoadWithRequest={allowWebViewRequest}
            onOpenWindow={() => undefined}
            onMessage={(event: WebViewMessageEvent) => { void controller.receive(event.nativeEvent.data); }}
            onError={() => controller.webViewFailed('error')}
            onHttpError={() => controller.webViewFailed('http-error')}
            onRenderProcessGone={() => controller.webViewFailed('render-process-gone')}
            onContentProcessDidTerminate={() => controller.webViewFailed('render-process-gone')}
          />
        </InkContainer>}
    </View>
  </View>;
}

export { EDITOR_UNAVAILABLE_NOTICE };
