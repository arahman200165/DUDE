package expo.modules.dudedevtoolssavespherecapture

import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

/** The trampoline's request store: process memory, exact capture links only, returned and cleared once. */
class LaunchRequestsTest {
  private val key = "0198a1b2-c3d4-7e5f-8a6b-7c8d9e0f1a2b"

  @Before fun clear() = LaunchRequests.reset()
  @After fun clearAfter() = LaunchRequests.reset()

  @Test fun takeReturnsTheNewestRequestOnceAndClearsIt() {
    assertNull(LaunchRequests.take())
    assertTrue(LaunchRequests.post("dude-devtools://savesphere/capture?mode=note"))
    assertTrue(LaunchRequests.post("dude-devtools://savesphere/capture?mode=photo"))
    assertEquals("dude-devtools://savesphere/capture?mode=photo", LaunchRequests.take())
    assertNull(LaunchRequests.take())
  }

  @Test fun everyShapeTheCaptureRouteAcceptsIsAccepted() {
    for (link in listOf("dude-devtools://savesphere/capture", "dude-devtools://savesphere/capture?mode=note", "dude-devtools://savesphere/capture?mode=link", "dude-devtools://savesphere/capture?mode=photo", "dude-devtools://savesphere/capture?shared=$key")) {
      assertEquals(link, LaunchRequests.canonical(link))
    }
  }

  @Test fun anythingElseIsRefusedAndNeverStored() {
    val bad = listOf(
      null, "", "dude-devtools://savesphere/capture?mode=other", "dude-devtools://savesphere/capture?mode=note&shared=$key", "dude-devtools://savesphere/capture?mode=note&x=1",
      "dude-devtools://savesphere/capture?shared=not-a-key", "dude-devtools://savesphere/capture?shared=${key.replace("-7", "-4")}", "dude-devtools://savesphere/capture?shared=${key.uppercase()}",
      "dude-devtools://savesphere/capture?text=secret", "dude-devtools://savesphere/capture?mode=note#frag", "dude-devtools://savesphere/capture/", "dude-devtools://savesphere/capture/extra",
      "dude-devtools://savesphere/vault", "dude-devtools://tools/base64", "dude-devtools://other/capture", "https://savesphere/capture", "dude-devtools://savesphere/capture?mode=note ", " dude-devtools://savesphere/capture",
      "dude-devtools://user@savesphere/capture", "dude-devtools://savesphere:80/capture", "dude-devtools://savesphere/capture?mode=" + "a".repeat(200),
    )
    for (link in bad) {
      assertNull(link, LaunchRequests.canonical(link))
      assertFalse(LaunchRequests.post(link))
    }
    assertNull(LaunchRequests.take())
  }

  @Test fun aRequestNotifiesTheRunningApp() {
    var calls = 0
    LaunchRequests.onRequest = { calls++ }
    LaunchRequests.post("dude-devtools://savesphere/capture?mode=link")
    LaunchRequests.post("dude-devtools://savesphere/vault")
    assertEquals(1, calls)
    LaunchRequests.onRequest = { throw IllegalStateException("listener failed") }
    assertTrue("a failing listener never loses the request", LaunchRequests.post("dude-devtools://savesphere/capture?mode=note"))
    assertEquals("dude-devtools://savesphere/capture?mode=note", LaunchRequests.take())
  }
}
