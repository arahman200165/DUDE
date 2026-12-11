package expo.modules.dudedevtoolsink

enum class PointerKind { STYLUS, ERASER, FINGER, OTHER }

enum class Phase { DOWN, MOVE, UP, CANCEL, HOVER, HOVER_EXIT }

/** What the router needs to know about one pointer of one event; the view reads it off the `MotionEvent`. Coordinates are view pixels. */
class PointerFacts(val kind: PointerKind, val phase: Phase, val xPx: Float, val yPx: Float, val primaryButton: Boolean = false, val timeMs: Long = 0L)

enum class Route {
  /** The children (the WebView) get the event. */
  PASS,
  /** The event is swallowed (palm rejection, a second pen pointer). */
  DROP,
  STROKE_START, STROKE_MOVE, STROKE_END, STROKE_CANCEL,
  /** A stylus gesture with the side button (or the eraser end) held: no wet stroke, the samples go to JavaScript as the eraser gesture stream. */
  ERASER_START, ERASER_MOVE, ERASER_END, ERASER_CANCEL,
}

/** [cancelChildren]: a finger gesture the WebView already has must be cancelled because the pen took over (a palm that landed first). */
class Decision(val route: Route, val cancelChildren: Boolean = false)

enum class RouterMode { IDLE, STROKE, ERASER }

/**
 * Who gets a touch (PD-222, Milestone 971). Pure and clock-free (the event time rides in [PointerFacts]).
 *
 * - A stylus (or the eraser end) that goes down inside the ink rect while [enabled] takes the gesture: a wet stroke, or with BUTTON_STYLUS_PRIMARY held at down an eraser gesture stream.
 * - Everything else, and every pointer outside the rect, goes to the WebView. Finger drawing is not handled here (the finger toggle is JavaScript's).
 * - Palm rejection: while a stylus gesture is active every finger event is dropped; while a stylus hovers ([HOVER_HOLD_MS] after the last hover event) or for [PALM_GRACE_MS] after it leaves or lifts a finger that goes down inside the rect is dropped. A finger
 *   gesture the WebView already had when the pen went down is cancelled once ([Decision.cancelChildren]) and its remaining events are dropped.
 */
class TouchRouter {
  var enabled: Boolean = false
  var viewport: InkViewport? = null

  var mode: RouterMode = RouterMode.IDLE
    private set

  private enum class FingerMode { NONE, PASSING, DROPPING }
  private var fingerMode = FingerMode.NONE
  private var hoverUntilMs: Long? = null
  private var lastStylusMs: Long? = null

  /** Forgets any gesture (the tool was switched off or the view was detached); returns what was active so the caller can cancel it. */
  fun reset(): RouterMode {
    val previous = mode
    mode = RouterMode.IDLE
    fingerMode = FingerMode.NONE
    hoverUntilMs = null
    lastStylusMs = null
    return previous
  }

  fun decide(p: PointerFacts): Decision = when (p.kind) {
    PointerKind.STYLUS, PointerKind.ERASER -> stylus(p)
    PointerKind.FINGER, PointerKind.OTHER -> finger(p)
  }

  private fun inRect(p: PointerFacts): Boolean = enabled && (viewport?.containsPx(p.xPx, p.yPx) ?: false)

  private fun palmGuardActive(timeMs: Long): Boolean {
    if (mode != RouterMode.IDLE) return true
    val hoverUntil = hoverUntilMs
    if (hoverUntil != null && timeMs <= hoverUntil) return true
    val last = lastStylusMs ?: return false
    return timeMs - last in 0..PALM_GRACE_MS
  }

  private fun stylus(p: PointerFacts): Decision {
    when (p.phase) {
      Phase.HOVER -> { hoverUntilMs = p.timeMs + HOVER_HOLD_MS; lastStylusMs = p.timeMs; return PASS }
      Phase.HOVER_EXIT -> { hoverUntilMs = null; lastStylusMs = p.timeMs; return PASS }
      Phase.DOWN -> {
        lastStylusMs = p.timeMs
        hoverUntilMs = null
        if (mode != RouterMode.IDLE) return DROP
        if (!inRect(p)) return PASS
        mode = if (p.kind == PointerKind.ERASER || p.primaryButton) RouterMode.ERASER else RouterMode.STROKE
        val cancel = fingerMode == FingerMode.PASSING
        fingerMode = if (fingerMode == FingerMode.NONE) FingerMode.NONE else FingerMode.DROPPING
        return Decision(if (mode == RouterMode.ERASER) Route.ERASER_START else Route.STROKE_START, cancel)
      }
      Phase.MOVE -> return when (mode) {
        RouterMode.STROKE -> Decision(Route.STROKE_MOVE)
        RouterMode.ERASER -> Decision(Route.ERASER_MOVE)
        RouterMode.IDLE -> PASS
      }
      Phase.UP, Phase.CANCEL -> {
        lastStylusMs = p.timeMs
        val up = p.phase == Phase.UP
        val route = when (mode) {
          RouterMode.STROKE -> if (up) Route.STROKE_END else Route.STROKE_CANCEL
          RouterMode.ERASER -> if (up) Route.ERASER_END else Route.ERASER_CANCEL
          RouterMode.IDLE -> Route.PASS
        }
        mode = RouterMode.IDLE
        return Decision(route)
      }
    }
  }

  private fun finger(p: PointerFacts): Decision {
    when (p.phase) {
      Phase.DOWN -> {
        if (mode != RouterMode.IDLE || (inRect(p) && palmGuardActive(p.timeMs))) { fingerMode = FingerMode.DROPPING; return DROP }
        fingerMode = FingerMode.PASSING
        return PASS
      }
      Phase.MOVE -> return when (fingerMode) {
        FingerMode.DROPPING -> DROP
        FingerMode.PASSING -> if (mode != RouterMode.IDLE) { fingerMode = FingerMode.DROPPING; Decision(Route.DROP, true) } else PASS
        FingerMode.NONE -> if (mode != RouterMode.IDLE) DROP else PASS
      }
      Phase.UP, Phase.CANCEL -> {
        val was = fingerMode
        fingerMode = FingerMode.NONE
        return if (was == FingerMode.DROPPING || (was == FingerMode.NONE && mode != RouterMode.IDLE)) DROP else PASS
      }
      Phase.HOVER, Phase.HOVER_EXIT -> return PASS
    }
  }

  companion object {
    /** How long after a stylus event a finger that lands inside the rect still counts as a palm. JavaScript uses 0.4 s after the pen leaves (Milestone 970). */
    const val PALM_GRACE_MS: Long = 400L

    /** A hover that is not refreshed (or ended) by another event for this long stops counting: Android sends hover events only when the pen moves, and a lost HOVER_EXIT must not block fingers for good. */
    const val HOVER_HOLD_MS: Long = 1200L
    private val PASS = Decision(Route.PASS)
    private val DROP = Decision(Route.DROP)
  }
}
