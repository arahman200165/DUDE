package expo.modules.dudedevtoolsink

import android.view.View
import expo.modules.kotlin.functions.Queues
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import expo.modules.kotlin.records.Field
import expo.modules.kotlin.records.Record

/** `inkRect` as JavaScript passes it: the ink container's rect in the WebView's CSS pixels. */
class InkRectRecord : Record {
  @Field var x: Double = 0.0
  @Field var y: Double = 0.0
  @Field var width: Double = 0.0
  @Field var height: Double = 0.0
}

/**
 * The Android wet layer (32-SS4, Milestone 971, PD-222): one native container view (`DudeInkContainerView`) that hosts the editor WebView and an `androidx.ink` overlay, plus `ack` and `cancel` for the
 * stroke handoff. The module has no permission, no activity, no service and no receiver; it never touches the network, a file or the document (Hermes and Kotlin never run Yjs, PD-157).
 */
class DudeDevToolsInkModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("DudeDevToolsInk")

    // The page painted the dry stroke (after two animation frames): the wet copy may go once the library finished it too.
    AsyncFunction("ack") { strokeId: String -> InkContainerRegistry.ack(strokeId) }.runOnQueue(Queues.MAIN)
    // JavaScript could not commit the stroke (or the editor closed): the wet copy goes now.
    AsyncFunction("cancel") { strokeId: String -> InkContainerRegistry.cancel(strokeId) }.runOnQueue(Queues.MAIN)

    View(DudeInkContainerView::class) {
      Events("onStrokeFinished", "onStrokeCancelled", "onEraserGesture")
      Prop("enabled") { view: DudeInkContainerView, value: Boolean -> view.setInkEnabled(value) }
      Prop("tool") { view: DudeInkContainerView, value: String? -> view.setTool(value) }
      Prop("brushSize") { view: DudeInkContainerView, value: Double? -> view.setBrushSize(value) }
      Prop("colour") { view: DudeInkContainerView, value: Double? -> view.setColour(value) }
      Prop("pixelRatio") { view: DudeInkContainerView, value: Double -> view.setPixelRatio(value) }
      Prop("inkRect") { view: DudeInkContainerView, value: InkRectRecord? ->
        view.setInkRect(value?.let { InkRect(it.x, it.y, it.width, it.height) })
      }
      OnViewDestroys { view: DudeInkContainerView -> view.destroy() }
      GroupView<DudeInkContainerView> {
        AddChildView { parent, child: View, index -> parent.addReactChild(child, index) }
        GetChildCount { parent -> parent.reactChildCountForJs() }
        GetChildViewAt { parent, index -> parent.reactChildAt(index) }
        RemoveChildViewAt { parent, index -> parent.removeReactChildAt(index) }
        RemoveChildView { parent, child: View -> parent.removeReactChild(child) }
      }
    }
  }
}
