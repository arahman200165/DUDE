package expo.modules.dudedevtoolshub

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class CaptureQueueEventsTest {
  @Test fun theActionIsPinnedBecauseTheWidgetReceiverDeclaresTheSameString() {
    assertEquals("expo.modules.dudedevtoolshub.action.CAPTURE_QUEUE_CHANGED", CaptureQueueEvents.ACTION)
  }

  @Test fun theActionIsNamespacedToThisPackageAndCarriesNoContent() {
    assertTrue(CaptureQueueEvents.ACTION.startsWith("expo.modules.dudedevtoolshub.action."))
    assertTrue(CaptureQueueEvents.ACTION.none { it.isWhitespace() })
  }
}
