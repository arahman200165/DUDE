package expo.modules.dudedevtoolshub

import android.content.Context
import android.util.Log
import androidx.work.CoroutineWorker
import androidx.work.WorkerParameters
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.job
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.File

/**
 * The capture upload job (32-SS3, Milestone 903, PD-186): a native Kotlin `CoroutineWorker` (headless JavaScript was rejected by the Milestone 890 spike) that uploads the file queue with no
 * JavaScript and no app UI. It reads ONLY `dude-uploader/target.json` (the Hub address, pins, device and key reference; no secret) and the queue directories, signs the Hub's device challenge
 * with the Keystore-backed `DeviceIdentity`, keeps the `ddt_` token in memory, and hands the queue to [CaptureUploadEngine] over ONE reused HTTP client ([HubDeviceSession]).
 *
 * - **One uploader.** It takes `UploadLock` first; while the JavaScript foreground drain holds the queue it ends with `Result.retry()` (WorkManager's backoff brings it back).
 * - **Stop means stop.** WorkManager cancels the coroutine; a watcher then cancels the blocking HTTP call itself (the loss is at most one idempotent chunk) and the run ends with `Result.retry()`.
 * - **Never `Result.failure()`.** A signing or key failure is "device refused" and ends the run quietly with the queue kept; any other unexpected exception retries a few times, then stops.
 * - **A capture waiting for its backoff** is woken by a delayed run of this same unique work, enqueued under the lock before it is released, so a later intake cannot be overtaken by it.
 *
 * It logs closed words and counts only: never a token, a nonce, a signature, a URL, a path, a name or a capture's content.
 */
class CaptureUploadWorker(context: Context, params: WorkerParameters) : CoroutineWorker(context, params) {
  override suspend fun doWork(): Result {
    val lock = UploadLock.shared
    if (!lock.tryAcquireWorker()) {
      // The foreground drain (or the lease of a lost one) holds the queue: come back later, never upload beside it.
      Log.i(TAG, "queue held by the foreground drain; retry")
      return Result.retry()
    }
    var finished = false
    try {
      val result = withContext(Dispatchers.IO) { upload(lock) }
      finished = true
      return result
    } catch (cancelled: CancellationException) {
      throw cancelled
    } catch (error: Throwable) {
      // A bug or a storage hiccup is never `Result.failure()` (which would end the unique work for good): retry a few times, then stop quietly.
      Log.w(TAG, "unexpected ${error.javaClass.simpleName}")
      recordRun(LastRun(System.currentTimeMillis(), "error", null, 0, 0, 0))
      return if (CaptureRunPolicy.retryAfterUnexpected(runAttemptCount)) Result.retry() else Result.success()
    } finally {
      if (!finished) lock.abortWorker()
    }
  }

  private suspend fun upload(lock: UploadLock): Result {
    val context = applicationContext
    val target = UploaderTarget.read(context)
    if (target == null) {
      Log.i(TAG, "no uploader target; queue kept")
      lock.abortWorker()
      recordRun(LastRun(System.currentTimeMillis(), "no-target", BlockReason.NOT_ENROLLED.code, 0, 0, 0))
      return Result.success()
    }
    val queue = CaptureQueue(File(context.filesDir, CAPTURE_DIRECTORY))
    val job = currentCoroutineContext().job
    val stopped = { !job.isActive }
    val http = try { PinnedHubTransport { }.runSession(target.hubUrl, target.pins, target.publicCaDomain) } catch (_: IllegalArgumentException) {
      // A target the transport refuses (a stored mode and domain that disagree): only a re-pairing repairs it.
      lock.abortWorker()
      recordRun(LastRun(System.currentTimeMillis(), "blocked", BlockReason.DEVICE_REFUSED.code, 0, 0, 0))
      return Result.success()
    }
    val session = HubDeviceSession(target, { keyRef, hub, nonce, device -> DeviceIdentity(context).signChallenge(keyRef, hub, nonce, device) }, http)
    return coroutineScope {
      // WorkManager stops a worker by cancelling this coroutine, but a blocking OkHttp call ignores that: cancel the call itself the moment the cancellation arrives.
      val watcher = launch(Dispatchers.Default) { try { awaitCancellation() } finally { http.cancel() } }
      try {
        val engine = CaptureUploadEngine(queue, session, target.deviceId, isStopped = stopped, onQueueChanged = { notifyQueueChanged() })
        var summary: RunSummary
        var decision: RunDecision
        do {
          summary = engine.run()
          decision = CaptureRunPolicy.decide(summary, System.currentTimeMillis())
          // `finishWorker` answers true while a trigger arrived during the pass (a share that landed late): scan again before ending. Otherwise it runs the block under the lock and releases it.
        } while (!summary.stopped && lock.finishWorker { endOfRun(summary, decision) })
        if (summary.stopped) lock.abortWorker()
        Log.i(TAG, "run ended: uploaded=${summary.uploaded} failed=${summary.failed} waiting=${summary.retrying} blocked=${summary.blocked?.code ?: "none"} stopped=${summary.stopped}")
        if (decision is RunDecision.Retry) Result.retry() else Result.success()
      } finally {
        watcher.cancel()
        http.close()
      }
    }
  }

  /** Under the lock, once, when the run is really over: the follow-up wake and the record the app reads. */
  private fun endOfRun(summary: RunSummary, decision: RunDecision) {
    val now = System.currentTimeMillis()
    recordRun(LastRun.of(summary, now))
    notifyQueueChanged()
    if (decision is RunDecision.WaitUntil) CaptureUploadScheduler.scheduleLater(applicationContext, decision.delayMs)
  }

  private fun recordRun(run: LastRun) { try { LastRun.write(CaptureUploadScheduler.uploaderDirectory(applicationContext), run) } catch (_: Exception) { /* the record is a courtesy to the app */ } }

  /** The widget's "N waiting" count refreshes from here: a payload-free broadcast ([CaptureQueueEvents]); the queue directory stays the one source of truth and the receiver recounts it. */
  private fun notifyQueueChanged() { CaptureQueueEvents.notifyChanged(applicationContext) }

  companion object { const val TAG = "SaveSphereUpload" }
}
