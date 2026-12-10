package expo.modules.dudedevtoolshub

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.IOException
import java.net.SocketTimeoutException

/** The state machine and the retry classification of the worker (32-SS3, Milestone 903, PD-164, PD-186): each row mirrors `reduceCaptureQueue` and `classifyCaptureError`. */
class CaptureQueueMachineTest {
  private val fresh = QueueStatus.NEW

  @Test fun theBackoffScheduleAndJitterAreTheJavaScriptOnes() {
    assertEquals(listOf(5_000L, 30_000L, 120_000L, 600_000L, 3_600_000L, 21_600_000L, 21_600_000L), listOf(1, 2, 3, 4, 5, 6, 7).map { CaptureQueueMachine.backoffMs(it) })
    assertEquals(4_500L, CaptureQueueMachine.backoffMs(1, 0.0))
    assertEquals(5_500L, CaptureQueueMachine.backoffMs(1, 1.0))
    assertEquals(5_000L, CaptureQueueMachine.backoffMs(1, 0.5))
    assertEquals(5_500L, CaptureQueueMachine.backoffMs(1, 7.0))
  }

  @Test fun anAttemptThatFailsIsCountedAndWaitsForItsBackoff() {
    val started = CaptureQueueMachine.attemptStarted(fresh)
    assertEquals(QueueStatus("pending-upload", 0, null, null), started)
    val failed = CaptureQueueMachine.attemptFailed(started, 1_000_000L, 0.5)
    assertEquals(QueueStatus("pending-upload", 1, 1_005_000L, null), failed)
    assertFalse(CaptureQueueMachine.isDue(failed, 1_004_999L))
    assertTrue(CaptureQueueMachine.isDue(failed, 1_005_000L))
    assertEquals(2, CaptureQueueMachine.attemptFailed(failed, 2_000_000L, null).attempts)
  }

  @Test fun theTwentiethFailedAttemptGivesUp() {
    var status = fresh
    repeat(19) { status = CaptureQueueMachine.attemptFailed(CaptureQueueMachine.attemptStarted(status), 0, null) }
    assertEquals("pending-upload", status.state)
    status = CaptureQueueMachine.attemptFailed(status, 0, null)
    assertEquals(QueueStatus("failed", 20, null, "gave-up"), status)
    // A failed capture never moves except through the owner's Retry.
    assertEquals(status, CaptureQueueMachine.attemptStarted(status))
    assertEquals(status, CaptureQueueMachine.attemptFailed(status, 0, null))
    assertEquals(status, CaptureQueueMachine.paused(status))
    assertFalse(CaptureQueueMachine.isDue(status, Long.MAX_VALUE))
  }

  @Test fun aRefusalFailsTheCaptureAndAPauseCountsNothing() {
    assertEquals(QueueStatus("failed", 1, null, "refused"), CaptureQueueMachine.refused(fresh, "refused"))
    assertEquals(QueueStatus("failed", 3, null, "too-large"), CaptureQueueMachine.refused(QueueStatus("pending-upload", 2, 5L, null), "too-large"))
    assertEquals(QueueStatus("locally-saved", 2, null, null), CaptureQueueMachine.paused(QueueStatus("pending-upload", 2, 99L, null)))
  }

  private fun classify(error: Throwable, step: Step = Step.UPLOAD, resumed: Boolean = false) = CaptureVerdicts.classify(error, step, resumed)
  private fun status(code: Int, error: String? = null, reason: String? = null) = HubStatusException(code, error, reason)

  @Test fun aDeviceLevelRefusalStopsTheRunWithoutCountingOrFailingAnything() {
    for (verdict in listOf(
      classify(status(401)), classify(status(403)), classify(status(403, "forbidden")), classify(DeviceRefusedException(BlockReason.DEVICE_REFUSED, "x")), classify(PinMismatchException()),
      classify(IOException("javax.net.ssl.SSLHandshakeException", IOException("tls-pin-mismatch"))), classify(status(404)), classify(status(404), Step.UPLOAD, false), classify(status(405)),
      classify(status(410), Step.POST), classify(status(503, "hub-transferred")),
    )) assertTrue(verdict is Verdict.Blocked)
    assertEquals(BlockReason.CATEGORY_OFF, (classify(status(403, "category-disabled")) as Verdict.Blocked).reason)
    assertEquals(BlockReason.CATEGORY_OFF, (classify(status(403, "forbidden", "category-disabled")) as Verdict.Blocked).reason)
    assertEquals(BlockReason.DEVICE_REFUSED, (classify(status(401)) as Verdict.Blocked).reason)
    assertEquals(BlockReason.HUB_UNAVAILABLE, (classify(PinMismatchException()) as Verdict.Blocked).reason)
    assertEquals(BlockReason.DEVICE_REFUSED, (classify(DeviceRefusedException(BlockReason.DEVICE_REFUSED, "key")) as Verdict.Blocked).reason)
  }

  @Test fun aPublicCaFailureIsTheNetworksAndNeverAStalePin() {
    val verdict = classify(IOException("tls-public-ca-untrusted", javax.net.ssl.SSLException("chain")))
    assertTrue(verdict is Verdict.Retry)
    assertTrue((verdict as Verdict.Retry).stop)
  }

  @Test fun a4xxForOneCaptureFailsThatCaptureOnly() {
    for (code in listOf(400, 402, 406, 411, 415, 422)) {
      val verdict = classify(status(code), Step.POST) as Verdict.Permanent
      assertEquals("refused", verdict.failure)
      assertEquals(code, verdict.status)
    }
    val tooLarge = classify(status(413)) as Verdict.Permanent
    assertEquals("too-large", tooLarge.failure)
    val refusal = classify(CaptureRefusalException("refused", "staged-file-missing")) as Verdict.Permanent
    assertEquals("staged-file-missing", refusal.code)
    assertNull(refusal.status)
  }

  @Test fun aTransientFailureBacksOffAndAUploadLostStartsTheFileAgain() {
    for (error in listOf<Throwable>(IOException("down"), SocketTimeoutException(), status(408), status(425), status(429), status(500), status(502), status(503), status(507))) {
      val verdict = classify(error) as Verdict.Retry
      assertTrue(verdict.stop)
      assertFalse(verdict.dropUploads)
    }
    val lost = classify(status(404), Step.UPLOAD, true) as Verdict.Retry
    assertTrue(lost.dropUploads)
    assertFalse(lost.stop)
    val abandoned = classify(UploadAbandonedException("expired")) as Verdict.Retry
    assertEquals("upload-lost", abandoned.code)
    assertTrue(abandoned.dropUploads)
    val noSuchUpload = classify(status(404, "not-found", "not-found"), Step.POST) as Verdict.Retry
    assertTrue(noSuchUpload.dropUploads)
    val conflict = classify(status(409), Step.UPLOAD) as Verdict.Retry
    assertTrue(conflict.dropUploads)
    assertFalse((classify(status(409), Step.POST) as Verdict.Retry).dropUploads)
    assertTrue(classify(RunStoppedException()) is Verdict.Stopped)
  }

  @Test fun onlyTheNetworkAndOverloadAreWorthAnotherTryInsideOneRun() {
    assertTrue(CaptureVerdicts.isTransient(IOException("x")))
    assertTrue(CaptureVerdicts.isTransient(status(500)))
    assertTrue(CaptureVerdicts.isTransient(status(429)))
    assertFalse(CaptureVerdicts.isTransient(status(507)))
    assertFalse(CaptureVerdicts.isTransient(status(400)))
    assertFalse(CaptureVerdicts.isTransient(status(401)))
    assertFalse(CaptureVerdicts.isTransient(status(503, "hub-transferred")))
    assertFalse(CaptureVerdicts.isTransient(PinMismatchException()))
    assertFalse(CaptureVerdicts.isTransient(DeviceRefusedException(BlockReason.DEVICE_REFUSED, "x")))
    assertFalse(CaptureVerdicts.isTransient(IOException("w", IOException("tls-pin-mismatch"))))
    assertFalse(CaptureVerdicts.isTransient(IllegalStateException()))
  }
}
