package expo.modules.dudedevtoolssavespherecapture

import android.app.Activity
import android.content.Intent
import android.net.Uri
import android.os.Bundle

/**
 * The trampoline for every in-app SaveSphere launcher (the widget and the Quick Settings tile at Milestone 903; none of them starts MainActivity directly). Not exported, no UI, `noHistory`.
 * It records the requested capture link in process memory BEFORE MainActivity starts, then opens MainActivity with the same link. JavaScript pulls the record with `takeLaunchRequest()`
 * once storage is open (and on every return to the foreground), so the request survives the case that a direct `PendingIntent` loses: the OS killed the process but kept the task, and
 * Android restarts MainActivity with its OLD launch intent and drops the new link (3 of 3 wrong in the Milestone 890 spike, 3 of 3 right through this trampoline). It accepts only a
 * capture link (`LaunchRequests.canonical`); anything else just finishes.
 */
class SaveSphereLaunchActivity : Activity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
    val link = intent?.dataString
    if (LaunchRequests.post(link)) {
      startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(LaunchRequests.canonical(link))).setPackage(packageName).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
    }
    finish()
  }
}
