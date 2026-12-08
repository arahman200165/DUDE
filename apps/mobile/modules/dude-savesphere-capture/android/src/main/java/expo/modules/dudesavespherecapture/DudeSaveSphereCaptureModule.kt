package expo.modules.dudesavespherecapture

import android.content.Intent
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

/**
 * JavaScript sees only the pending launch link: share intake runs in its own activity and writes files, never crossing the bridge, and the queue is read by JavaScript and the upload
 * worker from the files themselves. `takeLaunchRequest()` returns and clears the newest capture link requested by the trampoline (or by a capture link delivered while the app runs).
 * `onLaunchRequest` carries no payload: it only tells JavaScript to call `takeLaunchRequest()` again.
 */
class DudeSaveSphereCaptureModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("DudeSaveSphereCapture")
    Events("onLaunchRequest")
    OnCreate { LaunchRequests.onRequest = { sendEvent("onLaunchRequest", mapOf<String, Any?>()) } }
    OnDestroy { LaunchRequests.onRequest = null }
    // A capture link delivered while the app is alive is recorded too, so one JavaScript path serves the warm and the restarted case. Only an exact capture link is ever stored.
    OnNewIntent { intent: Intent -> if (intent.action == Intent.ACTION_VIEW) LaunchRequests.post(intent.dataString) }
    Function("takeLaunchRequest") { LaunchRequests.take() }
  }
}
