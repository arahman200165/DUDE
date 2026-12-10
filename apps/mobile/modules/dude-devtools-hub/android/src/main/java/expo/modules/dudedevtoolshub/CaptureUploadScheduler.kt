package expo.modules.dudedevtoolshub

import android.content.Context
import androidx.work.BackoffPolicy
import androidx.work.Constraints
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequest
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.WorkInfo
import androidx.work.WorkManager
import java.io.File
import java.util.concurrent.TimeUnit

/**
 * The enqueue policy of the capture upload job (32-SS3, Milestone 903, PD-186 "Uploads"). ONE unique, one-time job for captures only: a network constraint, exponential backoff from 30 s,
 * and never expedited, so Android never needs a foreground service for it. (The replica sync stays foreground-only; this amends PD-096 for captures alone.)
 *
 * The policy never lets backoff delay a new capture: every trigger (a share intake, a save on the capture screen, an app open) REPLACES the waiting work with an immediate run, unless a
 * worker is already running, in which case the running worker is NUDGED and scans the queue once more before it ends (`UploadLock`); the work itself is never cancelled for it, so a running
 * upload is not interrupted by every share. WorkManager's own backoff is the safety net for a stop; the worker's follow-up wake (a capture waiting for its backoff) is a delayed run of the
 * same unique work with a short cap (`CaptureRunPolicy.MAX_WAIT_MS`), so the 5 hour ceiling of WorkManager's backoff never applies to a capture.
 *
 * [schedule] is the public entry for the capture share intake (`dude-devtools-savesphere-capture`) and the JavaScript bridge; both pass the process-wide lock and the real WorkManager.
 */
class CaptureUploadScheduler internal constructor(private val lock: UploadLock, private val enqueuer: (delayMs: Long) -> Unit) {
  companion object {
    const val UNIQUE_WORK_NAME = "savesphere-capture-upload"
    private const val BACKOFF_SECONDS = 30L

    /** The request: a network constraint, backoff, no `setExpedited`. Public so the job's shape is asserted by a JVM test. */
    internal fun request(delayMs: Long): OneTimeWorkRequest {
      val builder = OneTimeWorkRequestBuilder<CaptureUploadWorker>()
        .setConstraints(Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build())
        .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, BACKOFF_SECONDS, TimeUnit.SECONDS)
      if (delayMs > 0) builder.setInitialDelay(delayMs, TimeUnit.MILLISECONDS)
      return builder.build()
    }

    private fun real(context: Context) = CaptureUploadScheduler(UploadLock.shared) { delayMs ->
      WorkManager.getInstance(context.applicationContext).enqueueUniqueWork(UNIQUE_WORK_NAME, ExistingWorkPolicy.REPLACE, request(delayMs))
    }

    /** Starts (or restarts) the upload: immediately, unless a worker is running and will pick the capture up itself. */
    @JvmStatic fun schedule(context: Context) {
      real(context).schedule()
      // Every trigger is a queue change somebody just made (an intake, a save, an app open): the widget's count follows it.
      CaptureQueueEvents.notifyChanged(context)
    }

    /** The worker's own delayed wake, enqueued from inside the worker under the lock. */
    internal fun scheduleLater(context: Context, delayMs: Long) = real(context).enqueue(delayMs)

    /** Cancels the job (a disconnect). A running upload stops; every capture stays queued. */
    @JvmStatic fun cancel(context: Context) { WorkManager.getInstance(context.applicationContext).cancelUniqueWork(UNIQUE_WORK_NAME) }

    /** The foreground drain asks for the queue; false when the worker is the uploader right now. */
    fun beginForeground(): Boolean = UploadLock.shared.tryAcquireForeground()
    fun endForeground() = UploadLock.shared.releaseForeground()

    /** What the app needs to know: is the job waiting or running, is a foreground drain holding the queue, and what did the last run do. */
    fun status(context: Context): Map<String, Any?> {
      val owner = UploadLock.shared.owner()
      val states = try { WorkManager.getInstance(context.applicationContext).getWorkInfosForUniqueWork(UNIQUE_WORK_NAME).get(5, TimeUnit.SECONDS).map { it.state } } catch (_: Exception) { emptyList() }
      val scheduled = states.any { it == WorkInfo.State.ENQUEUED || it == WorkInfo.State.RUNNING || it == WorkInfo.State.BLOCKED }
      return mapOf(
        "scheduled" to scheduled,
        "running" to (owner == UploadLock.Owner.WORKER),
        "foreground" to (owner == UploadLock.Owner.FOREGROUND),
        "lastRun" to LastRun.read(uploaderDirectory(context))?.toMap(),
      )
    }

    internal fun uploaderDirectory(context: Context): File = File(context.noBackupFilesDir, UploaderTarget.DIRECTORY)
  }

  /** [lock] first: a running worker is nudged and keeps going; anything else gets an immediate run that replaces whatever waits (a backoff, an earlier delayed wake). */
  internal fun schedule() {
    if (lock.nudge()) return
    enqueue(0)
  }

  internal fun enqueue(delayMs: Long) = enqueuer(delayMs)
}
