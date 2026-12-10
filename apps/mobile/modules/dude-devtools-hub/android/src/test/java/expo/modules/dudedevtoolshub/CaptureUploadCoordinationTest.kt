package expo.modules.dudedevtoolshub

import androidx.work.BackoffPolicy
import androidx.work.NetworkType
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import kotlin.concurrent.thread

/** The one-uploader rule, the enqueue policy and the follow-up of the capture job (32-SS3, Milestone 903, PD-186), without WorkManager's database: a fake enqueue records what would be scheduled. */
class CaptureUploadCoordinationTest {
  @get:Rule val folder = TemporaryFolder()
  private var clock = 1_000_000L

  private fun summary(uploaded: Int = 0, failed: Int = 0, retrying: Int = 0, blocked: BlockReason? = null, stopped: Boolean = false, wake: Long? = null) = RunSummary(uploaded, failed, retrying, blocked, stopped, wake)

  @Test fun theWorkerAndTheForegroundDrainNeverHoldTheQueueTogether() {
    val lock = UploadLock { clock }
    assertTrue(lock.tryAcquireWorker())
    assertFalse(lock.tryAcquireWorker())
    assertFalse(lock.tryAcquireForeground())
    assertEquals(UploadLock.Owner.WORKER, lock.owner())
    lock.abortWorker()
    assertTrue(lock.tryAcquireForeground())
    assertFalse(lock.tryAcquireWorker())
    assertEquals(UploadLock.Owner.FOREGROUND, lock.owner())
    lock.releaseForeground()
    assertEquals(UploadLock.Owner.NONE, lock.owner())
    assertTrue(lock.tryAcquireWorker())
  }

  @Test fun aForegroundDrainThatNeverReleasesCannotStarveTheWorkerForever() {
    val lock = UploadLock { clock }
    assertTrue(lock.tryAcquireForeground())
    clock += UploadLock.FOREGROUND_LEASE_MS - 1
    assertFalse(lock.tryAcquireWorker())
    clock += 2
    assertTrue(lock.tryAcquireWorker())
    // A release by the side that lost the lease does not release the new owner.
    lock.releaseForeground()
    assertEquals(UploadLock.Owner.WORKER, lock.owner())
  }

  @Test fun aTriggerDuringTheLastPassMakesTheWorkerScanAgainBeforeItEnds() {
    val lock = UploadLock { clock }
    val ended = AtomicInteger()
    assertTrue(lock.tryAcquireWorker())
    assertFalse("nothing is running yet when the lock is free", UploadLock { clock }.nudge())
    assertTrue("a running worker is nudged", lock.nudge())
    assertTrue("the worker must pass again", lock.finishWorker { ended.incrementAndGet() })
    assertEquals(0, ended.get())
    assertEquals(UploadLock.Owner.WORKER, lock.owner())
    assertFalse(lock.finishWorker { ended.incrementAndGet() })
    assertEquals(1, ended.get())
    assertEquals(UploadLock.Owner.NONE, lock.owner())
    assertFalse("after the worker is gone a trigger must enqueue its own run", lock.nudge())
  }

  @Test fun theWorkersFollowUpIsEnqueuedUnderTheLockSoAnIntakeCannotBeOvertakenByIt() {
    val lock = UploadLock { clock }
    val order = java.util.Collections.synchronizedList(ArrayList<String>())
    assertTrue(lock.tryAcquireWorker())
    val scheduler = CaptureUploadScheduler(lock) { delay -> order += "enqueue:$delay" }
    val inside = CountDownLatch(1)
    val intakeSaw = AtomicInteger(-1)
    val worker = thread {
      lock.finishWorker {
        inside.countDown()
        Thread.sleep(150)
        scheduler.enqueue(900_000) // the worker's own delayed wake
      }
    }
    assertTrue(inside.await(2, TimeUnit.SECONDS))
    // An intake arrives while the worker is finishing: it blocks on the lock until the worker's wake is enqueued, then sees no worker and enqueues an immediate run AFTER it.
    val intake = thread { scheduler.schedule(); intakeSaw.set(order.size) }
    worker.join(2_000); intake.join(2_000)
    assertEquals(listOf("enqueue:900000", "enqueue:0"), order.toList())
  }

  @Test fun everyTriggerEnqueuesAnImmediateRunUnlessAWorkerIsRunningAndWillRescan() {
    val lock = UploadLock { clock }
    val enqueued = ArrayList<Long>()
    val scheduler = CaptureUploadScheduler(lock) { enqueued += it }
    scheduler.schedule()
    scheduler.schedule()
    assertEquals(listOf(0L, 0L), enqueued)
    // The foreground drain holds the queue: the worker is still enqueued (it ends with retry until the drain is done).
    assertTrue(lock.tryAcquireForeground())
    scheduler.schedule()
    assertEquals(3, enqueued.size)
    lock.releaseForeground()
    // A running worker is never replaced: it is nudged.
    assertTrue(lock.tryAcquireWorker())
    scheduler.schedule()
    assertEquals(3, enqueued.size)
    assertTrue(lock.finishWorker { })
  }

  @Test fun theJobIsOneTimeNetworkConstrainedExponentialAndNeverExpedited() {
    val now = CaptureUploadScheduler.request(0)
    val spec = now.workSpec
    assertEquals(NetworkType.CONNECTED, spec.constraints.requiredNetworkType)
    assertEquals(BackoffPolicy.EXPONENTIAL, spec.backoffPolicy)
    assertEquals(30_000L, spec.backoffDelayDuration)
    assertFalse("expedited work would need a foreground service", spec.expedited)
    assertEquals(0L, spec.initialDelay)
    assertEquals(CaptureUploadWorker::class.java.name, spec.workerClassName)
    assertEquals(900_000L, CaptureUploadScheduler.request(900_000).workSpec.initialDelay)
  }

  @Test fun aRunThatWaitedOnABackoffWakesAgainWithAShortCapAndNeverSoonerThanFifteenSeconds() {
    val now = 1_000_000L
    assertEquals(RunDecision.Done::class, CaptureRunPolicy.decide(summary(uploaded = 2), now)::class)
    assertEquals(RunDecision.Done::class, CaptureRunPolicy.decide(summary(), now)::class)
    assertEquals(RunDecision.Retry::class, CaptureRunPolicy.decide(summary(stopped = true, wake = now + 5), now)::class)
    // Only the app can repair a device-level refusal: no wake.
    assertEquals(RunDecision.Done::class, CaptureRunPolicy.decide(summary(blocked = BlockReason.DEVICE_REFUSED, wake = now + 5_000), now)::class)
    assertEquals(15_000L, (CaptureRunPolicy.decide(summary(retrying = 1, wake = now + 5_000), now) as RunDecision.WaitUntil).delayMs)
    assertEquals(15_000L, (CaptureRunPolicy.decide(summary(retrying = 1, wake = now - 1), now) as RunDecision.WaitUntil).delayMs)
    assertEquals(120_000L, (CaptureRunPolicy.decide(summary(wake = now + 120_000), now) as RunDecision.WaitUntil).delayMs)
    // The queue's own 6 hour step is capped so it is never a 6 hour blind spot.
    assertEquals(CaptureRunPolicy.MAX_WAIT_MS, (CaptureRunPolicy.decide(summary(wake = now + 21_600_000), now) as RunDecision.WaitUntil).delayMs)
    assertEquals(15_000L, (CaptureRunPolicy.decide(summary(retrying = 1), now) as RunDecision.WaitUntil).delayMs)
  }

  @Test fun anUnexpectedExceptionRetriesAFewTimesThenStopsQuietly() {
    assertTrue(CaptureRunPolicy.retryAfterUnexpected(0))
    assertTrue(CaptureRunPolicy.retryAfterUnexpected(CaptureRunPolicy.MAX_UNEXPECTED_RETRIES - 1))
    assertFalse(CaptureRunPolicy.retryAfterUnexpected(CaptureRunPolicy.MAX_UNEXPECTED_RETRIES))
  }

  @Test fun theLastRunIsAClosedRecordTheAppCanRead() {
    val dir = File(folder.root, "dude-uploader")
    assertNull(LastRun.read(dir))
    LastRun.write(dir, LastRun.of(summary(uploaded = 2, failed = 1), 123L))
    val read = LastRun.read(dir)!!
    assertEquals("uploaded", read.outcome)
    assertEquals(2, read.uploaded)
    assertEquals(1, read.failed)
    assertNull(read.block)
    assertEquals(123L, read.at)
    LastRun.write(dir, LastRun.of(summary(blocked = BlockReason.CATEGORY_OFF), 5L))
    assertEquals("blocked", LastRun.read(dir)!!.outcome)
    assertEquals("category-off", LastRun.read(dir)!!.block)
    assertEquals("waiting", LastRun.of(summary(wake = 9), 1).outcome)
    assertEquals("idle", LastRun.of(summary(), 1).outcome)
    assertEquals("stopped", LastRun.of(summary(stopped = true), 1).outcome)
    File(dir, LastRun.FILE).writeText("{\"version\":1,\"at\":1,\"outcome\":\"surprise\",\"block\":null,\"uploaded\":0,\"failed\":0,\"retrying\":0}")
    assertNull(LastRun.read(dir))
    File(dir, LastRun.FILE).writeText("garbage")
    assertNull(LastRun.read(dir))
    // Nothing in it can carry content: the keys are closed.
    LastRun.write(dir, LastRun.of(summary(uploaded = 1), 1))
    assertEquals(setOf("version", "at", "outcome", "block", "uploaded", "failed", "retrying"), org.json.JSONObject(File(dir, LastRun.FILE).readText()).keys().asSequence().toSet())
  }
}
