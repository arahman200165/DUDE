package expo.modules.dudedevtoolshub

import org.json.JSONObject
import java.io.File

/**
 * Who may upload the capture queue RIGHT NOW (32-SS3, Milestone 903, PD-186 "One uploader"): the WorkManager worker, the JavaScript foreground drain (`CaptureQueueRunner`), or nobody.
 * Two uploaders on one directory race and create duplicate upload sessions, so each side takes this lock first and gives up when the other holds it. Both run in the app's one process, so
 * an in-memory lock is complete (a dead process holds nothing), and the foreground side holds a LEASE, so a JavaScript bug that never releases it cannot starve the worker for good.
 *
 * The lock also closes the race a plain "is it running?" check leaves: a capture that lands while the worker is on its last pass. [nudge] marks the lock dirty and tells the caller whether a
 * worker is running; [finishWorker] then refuses to end the run while it is dirty, so the worker scans once more, and when it does end, the scheduling it wants (a delayed wake) happens
 * INSIDE the lock, before any later intake can see the worker as gone and enqueue its own immediate run.
 */
internal class UploadLock(private val now: () -> Long = System::currentTimeMillis) {
  enum class Owner { NONE, WORKER, FOREGROUND }

  companion object {
    /** The longest the foreground drain may hold the queue without renewing. A drain of a few captures lasts seconds; a big file minutes. */
    const val FOREGROUND_LEASE_MS = 20 * 60_000L
    val shared = UploadLock()
  }

  private var owner = Owner.NONE
  private var dirty = false
  private var leaseEnd = 0L

  private fun expire() { if (owner == Owner.FOREGROUND && now() > leaseEnd) owner = Owner.NONE }

  @Synchronized fun owner(): Owner { expire(); return owner }

  @Synchronized fun tryAcquireWorker(): Boolean {
    expire()
    if (owner != Owner.NONE) return false
    owner = Owner.WORKER
    dirty = false
    return true
  }

  @Synchronized fun tryAcquireForeground(leaseMs: Long = FOREGROUND_LEASE_MS): Boolean {
    expire()
    if (owner != Owner.NONE) return false
    owner = Owner.FOREGROUND
    leaseEnd = now() + leaseMs
    return true
  }

  @Synchronized fun releaseForeground() { if (owner == Owner.FOREGROUND) owner = Owner.NONE }

  /** A capture was added or a trigger arrived. True when a worker is running and will scan the queue again before it ends (so nothing needs to be enqueued). */
  @Synchronized fun nudge(): Boolean {
    expire()
    if (owner != Owner.WORKER) return false
    dirty = true
    return true
  }

  /**
   * The worker reached the end of a pass. True when a [nudge] arrived since the last pass (scan again; the lock stays held). Otherwise [beforeRelease] runs under the lock (the worker's own
   * delayed wake is enqueued here) and the lock is released.
   */
  @Synchronized fun finishWorker(beforeRelease: () -> Unit): Boolean {
    if (dirty) { dirty = false; return true }
    try { beforeRelease() } finally { if (owner == Owner.WORKER) owner = Owner.NONE }
    return false
  }

  /** The worker ended abnormally: release without any scheduling. */
  @Synchronized fun abortWorker() { if (owner == Owner.WORKER) { owner = Owner.NONE; dirty = false } }
}

/** What the worker does after a run. */
internal sealed class RunDecision {
  /** Nothing is left that it can do now (the queue is empty, or only the app can repair what blocks it). */
  object Done : RunDecision()
  /** Wake again after [delayMs]: a capture waits for its backoff. */
  class WaitUntil(val delayMs: Long) : RunDecision()
  /** WorkManager stopped the run: let it run again with its own backoff. */
  object Retry : RunDecision()
}

internal object CaptureRunPolicy {
  /** A wake is never sooner than this (the first backoff is 5 s) and never later than [MAX_WAIT_MS]: the 6 h backoff steps of the queue do not become 6 h blind spots. */
  const val MIN_WAIT_MS = 15_000L
  const val MAX_WAIT_MS = 30 * 60_000L
  /** An unexpected exception (a bug, a storage hiccup) is retried this many times, then the run ends quietly instead of looping forever. */
  const val MAX_UNEXPECTED_RETRIES = 4

  fun decide(summary: RunSummary, now: Long): RunDecision = when {
    summary.stopped -> RunDecision.Retry
    summary.blocked != null -> RunDecision.Done
    summary.nextWakeAt != null -> RunDecision.WaitUntil((summary.nextWakeAt - now).coerceIn(MIN_WAIT_MS, MAX_WAIT_MS))
    summary.retrying > 0 -> RunDecision.WaitUntil(MIN_WAIT_MS)
    else -> RunDecision.Done
  }

  /** The closed word the last run is recorded with (it is shown to nobody but the app: a status, never content). */
  fun outcomeOf(summary: RunSummary): String = when {
    summary.stopped -> "stopped"
    summary.blocked != null -> "blocked"
    summary.retrying > 0 -> "waiting"
    summary.nextWakeAt != null -> "waiting"
    summary.uploaded > 0 || summary.failed > 0 -> "uploaded"
    else -> "idle"
  }

  fun retryAfterUnexpected(runAttemptCount: Int): Boolean = runAttemptCount < MAX_UNEXPECTED_RETRIES
}

/**
 * `dude-uploader/last-run.json` in the no-backup files directory: what the last worker run did, for the app to read (the worker has no way to reach JavaScript). Only closed words and counts:
 * the outcome, the block reason, how many captures were sent, failed or are waiting. No key, no name, no path, no text. It is overwritten by every run.
 */
internal class LastRun(val at: Long, val outcome: String, val block: String?, val uploaded: Int, val failed: Int, val retrying: Int) {
  fun toMap(): Map<String, Any?> = mapOf("at" to at, "outcome" to outcome, "block" to block, "uploaded" to uploaded, "failed" to failed, "retrying" to retrying)

  companion object {
    const val FILE = "last-run.json"
    val OUTCOMES = setOf("idle", "uploaded", "waiting", "blocked", "stopped", "no-target", "error")

    fun of(summary: RunSummary, at: Long) = LastRun(at, CaptureRunPolicy.outcomeOf(summary), summary.blocked?.code, summary.uploaded, summary.failed, summary.retrying)

    fun write(directory: File, run: LastRun) {
      directory.mkdirs()
      val json = JSONObject().put("version", 1).put("at", run.at).put("outcome", run.outcome).put("block", run.block ?: JSONObject.NULL)
        .put("uploaded", run.uploaded).put("failed", run.failed).put("retrying", run.retrying)
      writeAtomically(File(directory, FILE), json.toString())
    }

    fun read(directory: File): LastRun? = try {
      val json = JSONObject(File(directory, FILE).readText())
      val outcome = json.getString("outcome")
      if (json.getInt("version") != 1 || outcome !in OUTCOMES) null
      else LastRun(json.getLong("at"), outcome, if (json.isNull("block")) null else json.getString("block"), json.getInt("uploaded"), json.getInt("failed"), json.getInt("retrying"))
    } catch (_: Exception) { null }
  }
}
