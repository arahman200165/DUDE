package expo.modules.dudedevtoolsink

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class HandoffTrackerTest {
  private fun tracker(delay: Long = WET_REMOVAL_DELAY_MS) = HandoffTracker<String>(delay)
  private fun describe(e: HandoffEffect<String>): String = when (e) {
    is HandoffEffect.CancelInProgress -> "cancel:${e.strokeId}"
    is HandoffEffect.RemoveNow -> "now:${e.strokeId}"
    is HandoffEffect.RemoveAfter -> "after:${e.strokeId}:${e.delayMs}"
  }
  private fun List<HandoffEffect<String>>.d() = map(::describe)

  @Test fun theDelayIs33Milliseconds() { assertEquals(33L, WET_REMOVAL_DELAY_MS) }

  @Test fun finishedThenAckSchedulesTheDelayedRemoval() {
    val t = tracker()
    t.started("a", "ha"); t.lifted("a")
    assertEquals(emptyList<String>(), t.libraryFinished(listOf("ha")).d())
    assertEquals(listOf("after:a:33"), t.ack("a").d())
    assertEquals(1, t.size)
    assertEquals("now:a", describe(t.removalDue("a")!!))
    assertEquals(0, t.size)
  }

  @Test fun ackThenFinishedGivesTheSameResult() {
    val t = tracker()
    t.started("a", "ha"); t.lifted("a")
    assertEquals(emptyList<String>(), t.ack("a").d())
    assertEquals(listOf("after:a:33"), t.libraryFinished(listOf("ha")).d())
    assertEquals("now:a", describe(t.removalDue("a")!!))
  }

  @Test fun nothingIsRemovedUntilBothHaveHappened() {
    val t = tracker()
    t.started("a", "ha"); t.lifted("a")
    assertNull(t.removalDue("a"))
    t.ack("a")
    assertNull(t.removalDue("a"))
    assertEquals(1, t.size)
  }

  @Test fun anAckBeforeThePenLiftedIsIgnored() {
    val t = tracker()
    t.started("a", "ha")
    assertEquals(emptyList<String>(), t.ack("a").d())
    t.lifted("a")
    assertEquals(emptyList<String>(), t.libraryFinished(listOf("ha")).d())
    assertEquals(listOf("after:a:33"), t.ack("a").d())
  }

  @Test fun unknownAndRepeatedAcksAndForeignHandlesDoNothing() {
    val t = tracker()
    assertEquals(emptyList<String>(), t.ack("nope").d())
    t.started("a", "ha"); t.lifted("a")
    t.libraryFinished(listOf("other"))
    assertEquals(emptyList<String>(), t.ack("a").d())
    t.libraryFinished(listOf("ha"))
    assertEquals(emptyList<String>(), t.ack("a").d())   // already acked: the removal was scheduled by the first
    assertEquals(emptyList<String>(), t.cancel("nope").d())
  }

  @Test fun aSecondAckAfterTheSchedulingDoesNotScheduleAgain() {
    val t = tracker()
    t.started("a", "ha"); t.lifted("a"); t.libraryFinished(listOf("ha"))
    assertEquals(listOf("after:a:33"), t.ack("a").d())
    assertEquals(emptyList<String>(), t.ack("a").d())
  }

  @Test fun cancelWhileThePenIsDownCancelsTheInProgressStroke() {
    val t = tracker()
    t.started("a", "ha")
    assertEquals(listOf("cancel:a"), t.cancel("a").d())
    assertEquals(0, t.size)
  }

  @Test fun cancelAfterTheLibraryFinishedRemovesImmediately() {
    val t = tracker()
    t.started("a", "ha"); t.lifted("a"); t.libraryFinished(listOf("ha"))
    assertEquals(listOf("now:a"), t.cancel("a").d())
    assertEquals(0, t.size)
  }

  @Test fun cancelBeforeTheLibraryFinishedRemovesAsSoonAsItDoes() {
    val t = tracker()
    t.started("a", "ha"); t.lifted("a")
    assertEquals(emptyList<String>(), t.cancel("a").d())
    assertEquals(1, t.size)
    assertEquals(listOf("now:a"), t.libraryFinished(listOf("ha")).d())
    assertEquals(0, t.size)
  }

  @Test fun aLateAckAfterACancelDoesNothing() {
    val t = tracker()
    t.started("a", "ha"); t.lifted("a"); t.libraryFinished(listOf("ha"))
    t.cancel("a")
    assertEquals(emptyList<String>(), t.ack("a").d())
  }

  @Test fun cancelWhileTheDelayedRemovalIsPendingRemovesNowAndTheTimerFindsNothing() {
    val t = tracker()
    t.started("a", "ha"); t.lifted("a"); t.libraryFinished(listOf("ha")); t.ack("a")
    assertEquals(listOf("now:a"), t.cancel("a").d())
    assertNull(t.removalDue("a"))
  }

  @Test fun aNewStrokeStartsAndFinishesWhileAnEarlierOneIsStillWaitingForItsAck() {
    val t = tracker()
    t.started("a", "ha"); t.lifted("a"); t.libraryFinished(listOf("ha"))
    t.started("b", "hb")
    assertEquals(2, t.size)
    t.lifted("b")
    // the library reports both at once; only the acked one is scheduled, in order of arrival
    assertEquals(emptyList<String>(), t.libraryFinished(listOf("ha", "hb")).d())
    assertEquals(listOf("after:b:33"), t.ack("b").d())
    assertEquals("now:b", describe(t.removalDue("b")!!))
    assertEquals(1, t.size)
    assertTrue(t.contains("a"))
    assertFalse(t.contains("b"))
    assertEquals(listOf("after:a:33"), t.ack("a").d())
  }

  @Test fun aStrokeDrawingWhileAnotherIsHandedOffIsUntouchedByItsAck() {
    val t = tracker()
    t.started("a", "ha"); t.lifted("a")
    t.started("b", "hb")   // still drawing
    t.libraryFinished(listOf("ha"))
    assertEquals(listOf("after:a:33"), t.ack("a").d())
    assertEquals("now:a", describe(t.removalDue("a")!!))
    assertTrue(t.contains("b"))
    assertEquals(listOf("cancel:b"), t.cancel("b").d())
  }

  @Test fun aZeroDelayRemovesImmediately() {
    val t = tracker(0L)
    t.started("a", "ha"); t.lifted("a"); t.libraryFinished(listOf("ha"))
    assertEquals(listOf("now:a"), t.ack("a").d())
    assertEquals(0, t.size)
  }

  @Test fun clearCancelsDrawingStrokesAndRemovesTheRest() {
    val t = tracker()
    t.started("a", "ha"); t.lifted("a"); t.libraryFinished(listOf("ha"))
    t.started("b", "hb")
    assertEquals(listOf("now:a", "cancel:b"), t.clear().d())
    assertEquals(0, t.size)
  }
}
