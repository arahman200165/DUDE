package expo.modules.dudesavespherecapture

import android.app.Activity
import android.content.Intent
import android.os.Bundle
import android.widget.Toast

/**
 * Share to SaveSphere (32-SS3, Milestone 902, PD-186): the intake for `ACTION_SEND` and `ACTION_SEND_MULTIPLE`, separate from the tool share path on MainActivity. It copies the WHOLE
 * share into the app-private file queue on a worker thread while the activity stays alive (a share's temporary read grants die with it, and a translucent theme can wait where
 * `Theme.NoDisplay` cannot), then shows one toast and finishes, so the sender is back in front of the owner within the copy time (300 MiB took 1.4 s in the spike). It starts nothing:
 * no upload (the capture screen or the Milestone 903 job sends the queue later), no network, no MainActivity. Nothing it handles is logged.
 *
 * Android can hand a second share to an instance that is still copying the first (measured with two `am start` calls in a row: it called `onNewIntent` and the share was lost until
 * this was handled), so every intent, first or later, gets its own copy and the activity finishes only when the last one has ended.
 */
class SaveSphereShareActivity : Activity() {
  /** Copies in flight. Touched only on the main thread. */
  private var running = 0

  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
    handle(intent)
  }

  override fun onNewIntent(intent: Intent) {
    super.onNewIntent(intent)
    setIntent(intent)
    handle(intent)
  }

  private fun handle(share: Intent?) {
    if (!ShareIntents.isShare(share)) {
      if (running == 0) finish()
      return
    }
    val app = applicationContext
    running += 1
    Thread {
      val message = try {
        val result = CaptureIntake(java.io.File(app.filesDir, CaptureFormat.DIRECTORY)).ingest(ShareIntents.request(app, share!!))
        when {
          result.key == null -> R.string.savesphere_share_failed
          result.failures > 0 -> R.string.savesphere_share_saved_partial
          else -> R.string.savesphere_share_saved
        }
      } catch (_: Throwable) {
        R.string.savesphere_share_failed
      }
      runOnUiThread {
        Toast.makeText(app, message, Toast.LENGTH_SHORT).show()
        running -= 1
        if (running == 0) finish()
      }
    }.start()
  }
}
