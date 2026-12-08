package expo.modules.dudesavespherecapture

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
    assertTrue(LaunchRequests.post("dude://savesphere/capture?mode=note"))
    assertTrue(LaunchRequests.post("dude://savesphere/capture?mode=photo"))
    assertEquals("dude://savesphere/capture?mode=photo", LaunchRequests.take())
    assertNull(LaunchRequests.take())
  }

  @Test fun everyShapeTheCaptureRouteAcceptsIsAccepted() {
    for (link in listOf("dude://savesphere/capture", "dude://savesphere/capture?mode=note", "dude://savesphere/capture?mode=link", "dude://savesphere/capture?mode=photo", "dude://savesphere/capture?shared=$key")) {
      assertEquals(link, LaunchRequests.canonical(link))
    }
  }

  @Test fun anythingElseIsRefusedAndNeverStored() {
    val bad = listOf(
      null, "", "dude://savesphere/capture?mode=other", "dude://savesphere/capture?mode=note&shared=$key", "dude://savesphere/capture?mode=note&x=1",
      "dude://savesphere/capture?shared=not-a-key", "dude://savesphere/capture?shared=${key.replace("-7", "-4")}", "dude://savesphere/capture?shared=${key.uppercase()}",
      "dude://savesphere/capture?text=secret", "dude://savesphere/capture?mode=note#frag", "dude://savesphere/capture/", "dude://savesphere/capture/extra",
      "dude://savesphere/vault", "dude://tools/base64", "dude://other/capture", "https://savesphere/capture", "dude://savesphere/capture?mode=note ", " dude://savesphere/capture",
      "dude://user@savesphere/capture", "dude://savesphere:80/capture", "dude://savesphere/capture?mode=" + "a".repeat(200),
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
    LaunchRequests.post("dude://savesphere/capture?mode=link")
    LaunchRequests.post("dude://savesphere/vault")
    assertEquals(1, calls)
    LaunchRequests.onRequest = { throw IllegalStateException("listener failed") }
    assertTrue("a failing listener never loses the request", LaunchRequests.post("dude://savesphere/capture?mode=note"))
    assertEquals("dude://savesphere/capture?mode=note", LaunchRequests.take())
  }
}
