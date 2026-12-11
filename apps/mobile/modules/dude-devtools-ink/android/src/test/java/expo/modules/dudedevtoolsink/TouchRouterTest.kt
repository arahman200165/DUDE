package expo.modules.dudedevtoolsink

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class TouchRouterTest {
  // Rect (10,20) 100 x 50 CSS px at ratio 2: view pixels x 20..220, y 40..140.
  private fun router(enabled: Boolean = true, withRect: Boolean = true) = TouchRouter().apply {
    this.enabled = enabled
    viewport = if (withRect) InkViewport.of(InkRect(10.0, 20.0, 100.0, 50.0), 2.0) else null
  }

  private fun stylus(phase: Phase, x: Float = 100f, y: Float = 80f, t: Long = 0, button: Boolean = false) = PointerFacts(PointerKind.STYLUS, phase, x, y, button, t)
  private fun finger(phase: Phase, x: Float = 100f, y: Float = 80f, t: Long = 0) = PointerFacts(PointerKind.FINGER, phase, x, y, false, t)
  private fun TouchRouter.route(p: PointerFacts) = decide(p).route

  @Test fun aStylusDownInsideTheRectStartsAWetStrokeAndFollowsItToTheEnd() {
    val r = router()
    assertEquals(Route.STROKE_START, r.route(stylus(Phase.DOWN)))
    assertEquals(RouterMode.STROKE, r.mode)
    assertEquals(Route.STROKE_MOVE, r.route(stylus(Phase.MOVE, 300f, 300f, 5)))   // it may leave the rect: the stroke stays ours
    assertEquals(Route.STROKE_END, r.route(stylus(Phase.UP, 300f, 300f, 9)))
    assertEquals(RouterMode.IDLE, r.mode)
  }

  @Test fun aStylusCancelEndsTheStrokeAsCancelled() {
    val r = router()
    r.route(stylus(Phase.DOWN))
    assertEquals(Route.STROKE_CANCEL, r.route(stylus(Phase.CANCEL)))
    assertEquals(RouterMode.IDLE, r.mode)
  }

  @Test fun theEraserEndStartsAnEraserGestureNotAStroke() {
    val r = router()
    assertEquals(Route.ERASER_START, r.route(PointerFacts(PointerKind.ERASER, Phase.DOWN, 100f, 80f)))
    assertEquals(Route.ERASER_MOVE, r.route(PointerFacts(PointerKind.ERASER, Phase.MOVE, 110f, 80f)))
    assertEquals(Route.ERASER_END, r.route(PointerFacts(PointerKind.ERASER, Phase.UP, 110f, 80f)))
  }

  @Test fun theStylusSideButtonAtDownMakesAnEraserGestureStream() {
    val r = router()
    assertEquals(Route.ERASER_START, r.route(stylus(Phase.DOWN, button = true)))
    assertEquals(RouterMode.ERASER, r.mode)
    // the button state at later events does not matter
    assertEquals(Route.ERASER_MOVE, r.route(stylus(Phase.MOVE, button = false)))
    assertEquals(Route.ERASER_END, r.route(stylus(Phase.UP)))
    assertEquals(Route.ERASER_START, r.route(stylus(Phase.DOWN, button = true)))
    assertEquals(Route.ERASER_CANCEL, r.route(stylus(Phase.CANCEL)))
  }

  @Test fun theButtonPressedAfterDownDoesNotTurnTheStrokeIntoAnEraser() {
    val r = router()
    assertEquals(Route.STROKE_START, r.route(stylus(Phase.DOWN, button = false)))
    assertEquals(Route.STROKE_MOVE, r.route(stylus(Phase.MOVE, button = true)))
  }

  @Test fun aStylusOutsideTheRectGoesToTheWebView() {
    val r = router()
    assertEquals(Route.PASS, r.route(stylus(Phase.DOWN, 10f, 10f)))
    assertEquals(Route.PASS, r.route(stylus(Phase.MOVE, 100f, 80f)))   // moving into the rect does not start a stroke
    assertEquals(Route.PASS, r.route(stylus(Phase.UP, 100f, 80f)))
    assertEquals(RouterMode.IDLE, r.mode)
  }

  @Test fun theRectEdgesFollowTheViewportRule() {
    val r = router()
    assertEquals(Route.STROKE_START, r.route(stylus(Phase.DOWN, 20f, 40f)))
    r.route(stylus(Phase.UP, 20f, 40f))
    assertEquals(Route.PASS, r.route(stylus(Phase.DOWN, 220f, 100f)))
    r.route(stylus(Phase.UP, 220f, 100f))
    assertEquals(Route.PASS, r.route(stylus(Phase.DOWN, 100f, 140f)))
  }

  @Test fun aDisabledRouterOrNoRectPassesTheStylusToo() {
    assertEquals(Route.PASS, router(enabled = false).route(stylus(Phase.DOWN)))
    assertEquals(Route.PASS, router(withRect = false).route(stylus(Phase.DOWN)))
  }

  @Test fun aFingerGoesToTheWebViewEverywhereWhenNoPenIsNear() {
    val r = router()
    assertEquals(Route.PASS, r.route(finger(Phase.DOWN)))
    assertEquals(Route.PASS, r.route(finger(Phase.MOVE, 100f, 90f)))
    assertEquals(Route.PASS, r.route(finger(Phase.UP, 100f, 90f)))
    assertEquals(Route.PASS, r.route(finger(Phase.DOWN, 5f, 5f)))
    assertEquals(RouterMode.IDLE, r.mode)
  }

  @Test fun fingerEventsAreDroppedWhileAStylusStrokeIsActiveEvenOutsideTheRect() {
    val r = router()
    r.route(stylus(Phase.DOWN, t = 0))
    assertEquals(Route.DROP, r.route(finger(Phase.DOWN, 100f, 90f, 1)))
    assertEquals(Route.DROP, r.route(finger(Phase.MOVE, 100f, 95f, 2)))
    assertEquals(Route.DROP, r.route(finger(Phase.UP, 100f, 95f, 3)))
    assertEquals(Route.DROP, r.route(finger(Phase.DOWN, 5f, 5f, 4)))
    assertEquals(Route.DROP, r.route(finger(Phase.UP, 5f, 5f, 5)))
    assertEquals(Route.STROKE_MOVE, r.route(stylus(Phase.MOVE, t = 6)))
    assertEquals(RouterMode.STROKE, r.mode)
  }

  @Test fun fingerEventsAreDroppedWhileAnEraserGestureIsActive() {
    val r = router()
    r.route(stylus(Phase.DOWN, button = true))
    assertEquals(Route.DROP, r.route(finger(Phase.DOWN)))
  }

  @Test fun aFingerThatLandsInsideTheRectWhileTheStylusHoversIsAPalmAndIsDropped() {
    val r = router()
    r.route(stylus(Phase.HOVER, t = 1000))
    assertEquals(Route.DROP, r.route(finger(Phase.DOWN, 100f, 90f, 1100)))
    assertEquals(Route.DROP, r.route(finger(Phase.MOVE, 120f, 90f, 1110)))
    assertEquals(Route.DROP, r.route(finger(Phase.UP, 120f, 90f, 1120)))
    // outside the rect the finger still reaches the WebView
    assertEquals(Route.PASS, r.route(finger(Phase.DOWN, 5f, 5f, 1200)))
  }

  @Test fun aHoverThatEndedKeepsTheGuardForTheGraceThenReleasesIt() {
    val r = router()
    r.route(stylus(Phase.HOVER, t = 1000))
    r.route(stylus(Phase.HOVER_EXIT, t = 1100))
    assertEquals(Route.DROP, r.route(finger(Phase.DOWN, t = 1100 + TouchRouter.PALM_GRACE_MS)))
    r.route(finger(Phase.UP, t = 1600))
    assertEquals(Route.PASS, r.route(finger(Phase.DOWN, t = 1100 + TouchRouter.PALM_GRACE_MS + 1)))
  }

  @Test fun aHoverNobodyRefreshedStopsCountingSoALostExitCannotBlockFingers() {
    val r = router()
    r.route(stylus(Phase.HOVER, t = 1000))
    assertEquals(Route.DROP, r.route(finger(Phase.DOWN, t = 1000 + TouchRouter.HOVER_HOLD_MS)))
    r.route(finger(Phase.UP, t = 2300))
    // past the hold (the grace after the last stylus event is long over by then), a finger passes again
    assertEquals(Route.PASS, r.route(finger(Phase.DOWN, t = 1000 + TouchRouter.HOVER_HOLD_MS + 1)))
  }

  @Test fun theGraceAfterAStrokeEndsDropsAFingerInTheRectButNotOutside() {
    val r = router()
    r.route(stylus(Phase.DOWN, t = 0))
    r.route(stylus(Phase.UP, t = 50))
    assertEquals(Route.DROP, r.route(finger(Phase.DOWN, 100f, 90f, 200)))
    r.route(finger(Phase.UP, t = 210))
    assertEquals(Route.PASS, r.route(finger(Phase.DOWN, 5f, 5f, 200)))
    r.route(finger(Phase.UP, 5f, 5f, 205))
    assertEquals(Route.PASS, r.route(finger(Phase.DOWN, 100f, 90f, 50 + TouchRouter.PALM_GRACE_MS + 1)))
  }

  @Test fun theGuardAppliesOnlyWhileInkIsEnabled() {
    val r = router(enabled = false)
    r.route(stylus(Phase.HOVER, t = 0))
    assertEquals(Route.PASS, r.route(finger(Phase.DOWN, t = 10)))
  }

  @Test fun aFingerGestureTheWebViewAlreadyHadIsCancelledWhenThePenGoesDown() {
    val r = router()
    assertEquals(Route.PASS, r.route(finger(Phase.DOWN, 100f, 90f, 0)))
    val d = r.decide(stylus(Phase.DOWN, 110f, 90f, 5))
    assertEquals(Route.STROKE_START, d.route)
    assertTrue(d.cancelChildren)
    // the rest of that finger gesture is dropped and the cancel is sent once
    val move = r.decide(finger(Phase.MOVE, 100f, 95f, 6))
    assertEquals(Route.DROP, move.route)
    assertFalse(move.cancelChildren)
    assertEquals(Route.DROP, r.route(finger(Phase.UP, 100f, 95f, 7)))
  }

  @Test fun aSecondStylusPointerWhileOneIsActiveIsDropped() {
    val r = router()
    r.route(stylus(Phase.DOWN))
    assertEquals(Route.DROP, r.route(stylus(Phase.DOWN, 120f, 90f, 3)))
    assertEquals(RouterMode.STROKE, r.mode)
  }

  @Test fun otherPointerKindsBehaveLikeAFingerAndAMouseIsNeverATool() {
    val r = router()
    assertEquals(Route.PASS, r.route(PointerFacts(PointerKind.OTHER, Phase.DOWN, 100f, 80f)))
    r.route(PointerFacts(PointerKind.OTHER, Phase.UP, 100f, 80f))
    r.route(stylus(Phase.DOWN, t = 5))
    assertEquals(Route.DROP, r.route(PointerFacts(PointerKind.OTHER, Phase.DOWN, 100f, 80f, false, 6)))
  }

  @Test fun resetReportsWhatWasActiveAndForgetsEverything() {
    val r = router()
    r.route(stylus(Phase.DOWN))
    assertEquals(RouterMode.STROKE, r.reset())
    assertEquals(RouterMode.IDLE, r.mode)
    assertEquals(Route.PASS, r.route(finger(Phase.DOWN, t = 1)))
    assertEquals(RouterMode.IDLE, router().reset())
  }

  @Test fun hoverEventsAreNeverConsumed() {
    val r = router()
    assertEquals(Route.PASS, r.route(stylus(Phase.HOVER)))
    assertEquals(Route.PASS, r.route(stylus(Phase.HOVER_EXIT)))
    assertEquals(Route.PASS, r.route(finger(Phase.HOVER)))
  }
}
