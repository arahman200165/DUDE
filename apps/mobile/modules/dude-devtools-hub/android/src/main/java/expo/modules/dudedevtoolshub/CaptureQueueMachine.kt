package expo.modules.dudedevtoolshub

import java.io.IOException

/**
 * The capture queue state machine and the retry classification of the Kotlin upload worker (32-SS3, Milestone 903, PD-164, PD-186). [CaptureQueueMachine] is `reduceCaptureQueue` of
 * `@dude-devtools/savesphere/capture-queue` in Kotlin (the same states, the same backoff schedule, the same 20-attempt cap), so a capture the worker and the foreground runner both touch moves
 * through one vocabulary. [CaptureVerdicts] is `classifyCaptureError` of `apps/mobile/src/savesphere/capture/runner.ts` plus the worker rules of PD-186. Pure: no Android class, no clock.
 */
internal object CaptureQueueMachine {
  const val MAX_ATTEMPTS = 20
  /** Delays after the 1st, 2nd, ... failed attempt; the last repeats. Equal to `CAPTURE_QUEUE_BACKOFF_SCHEDULE_MS`. */
  val BACKOFF_MS = longArrayOf(5_000, 30_000, 120_000, 600_000, 3_600_000, 21_600_000)

  /** `jitter` in 0..1 moves the delay by up to +-10 %; null is the exact schedule. */
  fun backoffMs(attempt: Int, jitter: Double? = null): Long {
    val base = BACKOFF_MS[minOf(maxOf(1, attempt), BACKOFF_MS.size) - 1]
    if (jitter == null) return base
    return Math.round(base * (0.9 + 0.2 * jitter.coerceIn(0.0, 1.0)))
  }

  fun attemptStarted(status: QueueStatus): QueueStatus = if (status.state == "failed") status else status.copy(state = "pending-upload", nextAttemptAt = null)

  fun attemptFailed(status: QueueStatus, now: Long, jitter: Double?): QueueStatus {
    if (status.state == "failed") return status
    val attempts = status.attempts + 1
    if (attempts >= MAX_ATTEMPTS) return QueueStatus("failed", attempts, null, "gave-up")
    return QueueStatus("pending-upload", attempts, now + backoffMs(attempts, jitter), null)
  }

  fun refused(status: QueueStatus, failure: String): QueueStatus = if (status.state == "failed") status else QueueStatus("failed", status.attempts + 1, null, failure)

  /** An attempt that could not count (the device was refused, the worker was stopped): back to where it was, nothing counted. */
  fun paused(status: QueueStatus): QueueStatus = if (status.state == "failed") status else status.copy(state = "locally-saved", nextAttemptAt = null)

  fun isDue(status: QueueStatus, now: Long): Boolean = status.state != "failed" && (status.nextAttemptAt == null || status.nextAttemptAt <= now)
}

/** Why a run could not make progress and the queue was kept as it is. Only the app can repair these (a re-pairing, a trust refresh, the category switch). */
internal enum class BlockReason(val code: String) {
  NOT_ENROLLED("not-enrolled"), DEVICE_REFUSED("device-refused"), CATEGORY_OFF("category-off"), HUB_UNAVAILABLE("hub-unavailable"),
}

/** A non-2xx answer of the Hub: its status and the closed `error.code` and `error.reason` of its error envelope (never the message). */
internal class HubStatusException(val status: Int, val code: String?, val reason: String?) : IOException("Hub answered $status")

/** The device itself is refused or cannot prove itself: a key that cannot sign, a challenge or token the Hub refuses, a moved authority, a token that is still 401 after a refresh. */
internal class DeviceRefusedException(val block: BlockReason, message: String) : IOException(message)

/** The Hub certificate does not match the stored pin: only the app can repair it (it rewrites the target after a trust refresh), so the run stops. */
internal class PinMismatchException : IOException("The Hub certificate does not match its pin")

/** An upload session the Hub no longer has in a usable state (failed, aborted, expired, or for a file of another size): start the file's upload again. */
internal class UploadAbandonedException(message: String) : IOException(message)

/** The worker was stopped (WorkManager, or the foreground drain took over): the capture goes back to where it was and nothing is counted. */
internal class RunStoppedException : IOException("The run was stopped")

/** A capture that can never be sent (an oversized text, a missing staged file): failed with a closed [code]. */
internal class CaptureRefusalException(val failure: String, val code: String) : IOException(code)

internal sealed class Verdict {
  /** The run ends with the queue kept; the capture is paused, never counted and never failed. */
  class Blocked(val reason: BlockReason) : Verdict()
  /** THIS capture fails (`failed.json`); the owner Retries or Discards, and the run goes on with the next. */
  class Permanent(val failure: String, val code: String, val status: Int?) : Verdict()
  /** A failure that may pass: counted with the backoff. [stop] ends the run because the cause is shared (the network, the Hub). */
  class Retry(val code: String, val dropUploads: Boolean, val stop: Boolean) : Verdict()
  /** Stopped from outside: paused, the run ends. */
  object Stopped : Verdict()
}

internal enum class Step { UPLOAD, POST }

internal object CaptureVerdicts {
  /**
   * Maps whatever the Hub layer threw to what the queue does about it (PD-186 "Worker rules"). A 401 or 403, a refused or moved device, a signing failure and a pin mismatch STOP the run and keep
   * the queue; a 4xx for the capture (other than those) fails that capture; a network failure, 408, 425, 429 and 5xx back off. A TLS failure of a public-CA connection is the network's, never a
   * stale pin.
   */
  fun classify(error: Throwable, step: Step, resumedUpload: Boolean): Verdict {
    return when (error) {
      is RunStoppedException -> Verdict.Stopped
      is CaptureRefusalException -> Verdict.Permanent(error.failure, error.code, null)
      is DeviceRefusedException -> Verdict.Blocked(error.block)
      is PinMismatchException -> Verdict.Blocked(BlockReason.HUB_UNAVAILABLE)
      is UploadAbandonedException -> Verdict.Retry("upload-lost", dropUploads = true, stop = false)
      is HubStatusException -> classifyStatus(error, step, resumedUpload)
      else -> if (isPinMismatch(error)) Verdict.Blocked(BlockReason.HUB_UNAVAILABLE) else Verdict.Retry("network", dropUploads = false, stop = true)
    }
  }

  private fun classifyStatus(error: HubStatusException, step: Step, resumedUpload: Boolean): Verdict {
    val status = error.status
    if (status == 503 && error.code == "hub-transferred") return Verdict.Blocked(BlockReason.HUB_UNAVAILABLE)
    return when {
      status == 401 -> Verdict.Blocked(BlockReason.DEVICE_REFUSED)
      status == 403 -> Verdict.Blocked(if (error.code == "category-disabled" || error.reason == "category-disabled" || error.code?.contains("category", ignoreCase = true) == true) BlockReason.CATEGORY_OFF else BlockReason.DEVICE_REFUSED)
      // A resumed session the Hub no longer has, or a capture naming uploads it no longer has: upload again. Any other 404 is a Hub without these routes.
      status == 404 || status == 410 ->
        if ((step == Step.UPLOAD && resumedUpload) || (step == Step.POST && error.reason == "not-found")) Verdict.Retry("upload-lost", dropUploads = true, stop = false) else Verdict.Blocked(BlockReason.HUB_UNAVAILABLE)
      status == 405 -> Verdict.Blocked(BlockReason.HUB_UNAVAILABLE)
      status == 413 -> Verdict.Permanent("too-large", "too-large", 413)
      status == 409 -> Verdict.Retry("conflict", dropUploads = step == Step.UPLOAD, stop = false)
      status == 408 || status == 425 || status == 429 -> Verdict.Retry("rate-limited", dropUploads = false, stop = true)
      status == 507 -> Verdict.Retry("hub-full", dropUploads = false, stop = true)
      status >= 500 -> Verdict.Retry("server-error", dropUploads = false, stop = true)
      else -> Verdict.Permanent("refused", "refused", status)
    }
  }

  /** The transport names a pin failure in the message of the exception of the TLS handshake; a public-CA failure is `tls-public-ca-untrusted` and is deliberately not matched. */
  fun isPinMismatch(error: Throwable): Boolean = generateSequence(error) { it.cause }.any { it.message?.contains("tls-pin-mismatch") == true }

  /** Worth another try inside one run (a dropped connection, overload): never a refusal, a stop or a cancelled call. */
  fun isTransient(error: Throwable): Boolean = when (error) {
    is HubStatusException -> error.status == 408 || error.status == 429 || (error.status >= 500 && error.status != 507 && !(error.status == 503 && error.code == "hub-transferred"))
    is RunStoppedException, is DeviceRefusedException, is PinMismatchException, is UploadAbandonedException, is CaptureRefusalException -> false
    is IOException -> !isPinMismatch(error)
    else -> false
  }
}
