package expo.modules.dudedevtoolssavespherecapture

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File

/** The widget's and the tile's number: complete captures only, counted from directory names and two existence checks (never a file's content). */
class WaitingCountTest {
  @get:Rule val folder = TemporaryFolder()

  private val keys = listOf(
    "0198a1b2-c3d4-7e5f-8a6b-7c8d9e0f1a01", "0198a1b2-c3d4-7e5f-8a6b-7c8d9e0f1a02", "0198a1b2-c3d4-7e5f-8a6b-7c8d9e0f1a03", "0198a1b2-c3d4-7e5f-8a6b-7c8d9e0f1a04",
  )
  private fun root() = File(folder.root, CaptureFormat.DIRECTORY)
  private fun capture(key: String, envelope: Boolean = true, partial: Boolean = false, extra: String? = null) {
    val dir = File(root(), key).also { it.mkdirs() }
    if (envelope) File(dir, CaptureFormat.ENVELOPE).writeText("{}")
    if (partial) File(dir, CaptureFormat.PARTIAL).writeText("")
    if (extra != null) File(dir, extra).writeText("{}")
  }

  @Test fun aMissingOrEmptyQueueHasNothingWaiting() {
    assertEquals(0, WaitingCount.of(root()))
    root().mkdirs()
    assertEquals(0, WaitingCount.of(root()))
  }

  @Test fun onlyCompleteCapturesAreCounted() {
    capture(keys[0])
    capture(keys[1], partial = true)
    capture(keys[2], envelope = false)
    capture(keys[3], extra = "failed.json")
    // A failed capture still needs the owner, and the envelope is enough: nothing is parsed.
    assertEquals(2, WaitingCount.of(root()))
  }

  @Test fun entriesThatAreNotCaptureKeysOrNotDirectoriesAreIgnored() {
    capture(keys[0])
    File(root(), "not-a-key").mkdirs().also { File(root(), "not-a-key/${CaptureFormat.ENVELOPE}").writeText("{}") }
    File(root(), "0198a1b2-c3d4-4e5f-8a6b-7c8d9e0f1a99").mkdirs()
    File(root(), keys[1]).writeText("a file, not a directory")
    assertEquals(1, WaitingCount.of(root()))
  }

  @Test fun theDisplayCapsAt99AndKeepsSmallNumbersExact() {
    assertEquals(WaitingCount.Display(0, false), WaitingCount.display(0))
    assertEquals(WaitingCount.Display(0, false), WaitingCount.display(-3))
    assertTrue(WaitingCount.display(0).none)
    assertEquals(WaitingCount.Display(1, false), WaitingCount.display(1))
    assertEquals(WaitingCount.Display(99, false), WaitingCount.display(99))
    assertEquals(WaitingCount.Display(99, true), WaitingCount.display(100))
    assertEquals(WaitingCount.Display(99, true), WaitingCount.display(Int.MAX_VALUE))
    assertFalse(WaitingCount.display(100).none)
  }
}
