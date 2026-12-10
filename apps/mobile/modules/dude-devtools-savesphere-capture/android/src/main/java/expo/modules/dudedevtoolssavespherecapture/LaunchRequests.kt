package expo.modules.dudedevtoolssavespherecapture

import java.util.concurrent.atomic.AtomicReference

/**
 * The newest SaveSphere capture link asked for by a launcher (the widget and the tile at Milestone 903, any in-app shortcut), held in PROCESS MEMORY only. A process that died has nothing
 * to replay, which is the point: after an OS kill that keeps the task Android restarts MainActivity with its OLD launch intent and drops the new link (3 of 3 wrong in the Milestone 890
 * spike); the trampoline records the request here first, and JavaScript pulls it with `takeLaunchRequest()` once storage is open.
 *
 * A link carries only a fixed mode word or an opaque queue key, never content, and anything else is refused here before it is stored: `dude-devtools://savesphere/capture`, optionally
 * `?mode=note|link|photo` or `?shared=<UUIDv7>`.
 */
object LaunchRequests {
  private val LINK = Regex("^dude-devtools://savesphere/capture(?:\\?(?:mode=(note|link|photo)|shared=([0-9a-f-]{36})))?$")
  private val pending = AtomicReference<String?>(null)

  /** Called after a request is recorded while the app runs (the module turns it into an event). Set and cleared by the module. */
  @Volatile var onRequest: (() -> Unit)? = null

  /** The link as it is stored, or null when [raw] is not exactly a capture link. */
  fun canonical(raw: String?): String? {
    if (raw == null || raw.length > 128) return null
    val match = LINK.matchEntire(raw) ?: return null
    val shared = match.groupValues[2]
    return if (shared.isNotEmpty() && !CaptureFormat.isKey(shared)) null else raw
  }

  /** Records [raw] when it is a capture link (replacing an older request) and answers whether it was. */
  fun post(raw: String?): Boolean {
    val link = canonical(raw) ?: return false
    pending.set(link)
    try { onRequest?.invoke() } catch (_: Exception) { /* the pull on the next foreground still finds it */ }
    return true
  }

  /** Returns and clears the pending request. */
  fun take(): String? = pending.getAndSet(null)

  /** For tests. */
  internal fun reset() { pending.set(null); onRequest = null }
}
