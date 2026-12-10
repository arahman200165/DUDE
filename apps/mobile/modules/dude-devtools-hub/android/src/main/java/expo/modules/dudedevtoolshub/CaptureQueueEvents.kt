package expo.modules.dudedevtoolshub

import android.content.Context
import android.content.Intent

/**
 * The one-way "the capture queue changed" signal of the upload job (32-SS3, Milestone 903 part B). The job runs in a process that may never have loaded any SaveSphere UI code (a worker-only
 * process), and `dude-devtools-hub` must not depend on the module that owns the widget (`dude-devtools-savesphere-capture` depends on this one), so the contract is a plain in-package broadcast: [ACTION],
 * sent explicitly to this app (`setPackage`), no extras, never any content. The widget receiver declares the action in its (non-exported) manifest entry and recounts the queue directories.
 * Any number of listeners may declare it; nobody has to be registered for a send to be harmless.
 */
object CaptureQueueEvents {
  /** Pinned by `CaptureQueueEventsTest` and by `tests/mobile-native-privacy.test.mjs` (the widget receiver's intent filter must carry exactly this string). */
  const val ACTION = "expo.modules.dudedevtoolshub.action.CAPTURE_QUEUE_CHANGED"

  /** The intent that announces a change: this app only, no extras. */
  fun intent(packageName: String): Intent = Intent(ACTION).setPackage(packageName)

  @JvmStatic fun notifyChanged(context: Context) {
    try { context.applicationContext.sendBroadcast(intent(context.packageName)) } catch (_: Exception) { /* a widget that is not refreshed is a courtesy lost, never an upload failed */ }
  }
}
