package expo.modules.dudedevtoolssavespherecapture

import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

/** The links of the widget and the tile: a closed set, each one exactly a link the trampoline stores and the capture route accepts. */
class CaptureLaunchLinksTest {
  @Before fun clear() = LaunchRequests.reset()
  @After fun clearAfter() = LaunchRequests.reset()

  @Test fun everyModeHasItsOwnFixedLink() {
    assertEquals("dude-devtools://savesphere/capture", CaptureLaunchLinks.link(CaptureLaunchMode.OPEN))
    assertEquals("dude-devtools://savesphere/capture?mode=note", CaptureLaunchLinks.link(CaptureLaunchMode.NOTE))
    assertEquals("dude-devtools://savesphere/capture?mode=link", CaptureLaunchLinks.link(CaptureLaunchMode.LINK))
    assertEquals("dude-devtools://savesphere/capture?mode=photo", CaptureLaunchLinks.link(CaptureLaunchMode.PHOTO))
    assertEquals(4, CaptureLaunchMode.values().size)
  }

  @Test fun theTrampolineAcceptsEveryLinkUnchanged() {
    for (mode in CaptureLaunchMode.values()) {
      val link = CaptureLaunchLinks.link(mode)
      assertEquals(link, LaunchRequests.canonical(link))
      assertTrue(LaunchRequests.post(link))
      assertEquals(link, LaunchRequests.take())
    }
    assertNull(LaunchRequests.take())
  }

  @Test fun theLinksCarryNoContentOnlyAFixedModeWord() {
    for (mode in CaptureLaunchMode.values()) {
      val link = CaptureLaunchLinks.link(mode)
      assertTrue(link.length < 64)
      assertTrue(link.none { it == '#' || it == '&' || it == '%' || it.isWhitespace() })
      if (mode.word != null) assertTrue(link.endsWith("?mode=${mode.word}")) else assertTrue(!link.contains('?'))
    }
  }
}
