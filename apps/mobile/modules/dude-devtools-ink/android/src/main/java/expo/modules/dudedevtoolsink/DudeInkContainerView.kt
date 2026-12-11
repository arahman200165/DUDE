package expo.modules.dudedevtoolsink

import android.content.Context
import android.graphics.Matrix
import android.graphics.Path
import android.os.SystemClock
import android.view.MotionEvent
import android.view.View
import androidx.ink.authoring.InProgressStrokeId
import androidx.ink.authoring.InProgressStrokesFinishedListener
import androidx.ink.authoring.InProgressStrokesView
import androidx.ink.brush.Brush
import androidx.ink.brush.InputToolType
import androidx.ink.brush.StockBrushes
import androidx.ink.strokes.MutableStrokeInputBatch
import androidx.ink.strokes.Stroke
import androidx.ink.strokes.StrokeInput
import androidx.input.motionprediction.MotionEventPredictor
import expo.modules.kotlin.AppContext
import expo.modules.kotlin.viewevent.EventDispatcher
import expo.modules.kotlin.views.ExpoView
import java.util.UUID

/**
 * The one native container of the note editor (32-SS4, Milestone 971, PD-222). React Native children (the editor WebView) are laid out by React Native as usual; this view adds an `androidx.ink`
 * `InProgressStrokesView` ABOVE them, masked to the ink container's rect, and decides in [dispatchTouchEvent] who gets each touch ([TouchRouter]): a stylus that goes down inside the rect takes a wet
 * stroke, everything else goes to the WebView. Strokes are built from `StrokeInput` at the portable unit length ([PORTABLE_UNIT_CM]) and drawn through `scale(pixelRatio) + translate(rect)`.
 *
 * A finished stroke is reported as raw portable columns (`onStrokeFinished`); JavaScript packs them with `packStrokeData` (one codec, in TypeScript) and sends the bridge `ink-stroke`. The wet copy
 * stays until JavaScript calls `ack(strokeId)` AND the library reported the stroke finished, and is removed [WET_REMOVAL_DELAY_MS] later ([HandoffTracker]). Eraser and lasso gestures run in the WebView;
 * a stylus gesture with the side button held (or the eraser end) is reported as `onEraserGesture` samples instead of a stroke.
 */
class DudeInkContainerView(context: Context, appContext: AppContext) : ExpoView(context, appContext) {
  private val onStrokeFinished by EventDispatcher<Map<String, Any?>>()
  private val onStrokeCancelled by EventDispatcher<Map<String, Any?>>()
  private val onEraserGesture by EventDispatcher<Map<String, Any?>>()

  private val strokesView = InProgressStrokesView(context)
  private val router = TouchRouter()
  private val tracker = HandoffTracker<InProgressStrokeId>()
  private val pendingRemovals = HashMap<String, Runnable>()
  private var predictor: MotionEventPredictor? = null

  private var rect: InkRect? = null
  private var pixelRatio: Double = 1.0
  private var viewport: InkViewport? = null
  private var inkEnabled = false
  private var toolKind = InkToolKind.PEN
  private var brushSize = DEFAULT_BRUSH_SIZE
  private var colourArgb = DEFAULT_WET_ARGB
  private var colourSet = false

  private class Active(val id: String, val handle: InProgressStrokeId, val recorder: StrokeRecorder, val tool: InkToolKind, val size: Float, val argb: Int, val colourSet: Boolean, val startEpochMs: Long)

  private var active: Active? = null
  private var activePointerId = -1
  private var eraserOriginMs = 0L

  private val finishedListener = object : InProgressStrokesFinishedListener {
    override fun onStrokesFinished(strokes: Map<InProgressStrokeId, Stroke>) = apply(tracker.libraryFinished(strokes.keys))
  }

  init {
    addView(strokesView, LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT))
    strokesView.addFinishedStrokesListener(finishedListener)
    InkContainerRegistry.register(this)
  }

  // ---- props ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------

  fun setInkRect(value: InkRect?) { rect = value; refreshViewport() }
  fun setPixelRatio(value: Double) { pixelRatio = value; refreshViewport() }
  fun setInkEnabled(value: Boolean) { inkEnabled = value; refreshViewport() }
  fun setTool(value: String?) { toolKind = InkToolKind.parse(value) }
  fun setBrushSize(value: Double?) { brushSize = clampBrushSize(value) }
  fun setColour(value: Double?) { colourSet = value != null && value.isFinite(); colourArgb = colourFromJs(value) }

  private fun refreshViewport() {
    viewport = InkViewport.of(rect, pixelRatio)
    router.viewport = viewport
    router.enabled = inkEnabled
    strokesView.maskPath = Path().also { path -> viewport?.let { path.addRect(it.leftPx, it.topPx, it.rightPx, it.bottomPx, Path.Direction.CW) } }
    if (!inkEnabled || viewport == null) {
      if (router.mode != RouterMode.IDLE) {
        val previous = router.reset()
        if (previous == RouterMode.STROKE) cancelActiveStroke("gesture")
        activePointerId = -1
      }
    }
  }

  // ---- layout: React Native lays out its children, this view only fills the overlay -----------------------------------------------------------------------------------------------------

  override fun onMeasure(widthMeasureSpec: Int, heightMeasureSpec: Int) {
    val w = MeasureSpec.getSize(widthMeasureSpec)
    val h = MeasureSpec.getSize(heightMeasureSpec)
    setMeasuredDimension(w, h)
    strokesView.measure(MeasureSpec.makeMeasureSpec(w, MeasureSpec.EXACTLY), MeasureSpec.makeMeasureSpec(h, MeasureSpec.EXACTLY))
  }

  override fun onLayout(changed: Boolean, l: Int, t: Int, r: Int, b: Int) {
    for (i in 0 until childCount) {
      val c = getChildAt(i)
      if (c === strokesView) c.layout(0, 0, r - l, b - t) else c.layout(c.left, c.top, c.right, c.bottom)
    }
  }

  // React Native child bookkeeping: the overlay is always the last child and is invisible to React Native's indices.
  private val reactChildCount: Int get() = childCount - 1
  fun addReactChild(child: View, index: Int) { addView(child, index.coerceIn(0, reactChildCount)) }
  fun reactChildAt(index: Int): View? = if (index in 0 until reactChildCount) getChildAt(index) else null
  fun reactChildCountForJs(): Int = reactChildCount
  fun removeReactChildAt(index: Int) { if (index in 0 until reactChildCount) removeViewAt(index) }
  fun removeReactChild(child: View) { if (child !== strokesView) removeView(child) }

  // ---- touch routing --------------------------------------------------------------------------------------------------------------------------------------------------------------------

  private fun kindOf(toolType: Int): PointerKind = when (toolType) {
    MotionEvent.TOOL_TYPE_STYLUS -> PointerKind.STYLUS
    MotionEvent.TOOL_TYPE_ERASER -> PointerKind.ERASER
    MotionEvent.TOOL_TYPE_FINGER -> PointerKind.FINGER
    else -> PointerKind.OTHER
  }

  override fun dispatchGenericMotionEvent(ev: MotionEvent): Boolean {
    val phase = when (ev.actionMasked) {
      MotionEvent.ACTION_HOVER_ENTER, MotionEvent.ACTION_HOVER_MOVE -> Phase.HOVER
      MotionEvent.ACTION_HOVER_EXIT -> Phase.HOVER_EXIT
      else -> null
    }
    if (phase != null && ev.pointerCount > 0) {
      val kind = kindOf(ev.getToolType(0))
      if (kind == PointerKind.STYLUS || kind == PointerKind.ERASER) router.decide(PointerFacts(kind, phase, ev.getX(0), ev.getY(0), false, ev.eventTime))
    }
    return super.dispatchGenericMotionEvent(ev)
  }

  override fun dispatchTouchEvent(ev: MotionEvent): Boolean {
    val phase = when (ev.actionMasked) {
      MotionEvent.ACTION_DOWN, MotionEvent.ACTION_POINTER_DOWN -> Phase.DOWN
      MotionEvent.ACTION_MOVE -> Phase.MOVE
      MotionEvent.ACTION_UP, MotionEvent.ACTION_POINTER_UP -> Phase.UP
      MotionEvent.ACTION_CANCEL -> Phase.CANCEL
      else -> return super.dispatchTouchEvent(ev)
    }
    val index = if (phase == Phase.DOWN || phase == Phase.UP) ev.actionIndex else activeIndex(ev)
    val primary = (ev.buttonState and MotionEvent.BUTTON_STYLUS_PRIMARY) != 0
    val decision = router.decide(PointerFacts(kindOf(ev.getToolType(index)), phase, ev.getX(index), ev.getY(index), primary, ev.eventTime))
    if (decision.cancelChildren) cancelChildren(ev)
    when (decision.route) {
      Route.PASS -> return super.dispatchTouchEvent(ev)
      Route.DROP -> return true
      Route.STROKE_START -> { activePointerId = ev.getPointerId(index); takeGesture(ev); beginStroke(ev, index) }
      Route.STROKE_MOVE -> consume(ev, activeIndex(ev), false)
      Route.STROKE_END -> { consume(ev, activeIndex(ev), true); activePointerId = -1 }
      Route.STROKE_CANCEL -> { cancelActiveStroke("gesture"); activePointerId = -1 }
      Route.ERASER_START -> { activePointerId = ev.getPointerId(index); takeGesture(ev); eraserOriginMs = ev.eventTime; emitEraser("down", ev, index) }
      Route.ERASER_MOVE -> emitEraser("move", ev, activeIndex(ev))
      Route.ERASER_END -> { emitEraser("up", ev, activeIndex(ev)); activePointerId = -1 }
      Route.ERASER_CANCEL -> { emitEraser("cancel", ev, activeIndex(ev)); activePointerId = -1 }
    }
    return true
  }

  private fun activeIndex(ev: MotionEvent): Int {
    if (activePointerId < 0) return 0
    val i = ev.findPointerIndex(activePointerId)
    return if (i >= 0) i else 0
  }

  /** The pen owns the gesture: no ancestor (a React Native ScrollView) may steal it, and a finger gesture the WebView already had is cancelled by the router's decision. */
  private fun takeGesture(ev: MotionEvent) {
    parent?.requestDisallowInterceptTouchEvent(true)
    requestUnbufferedDispatch(ev)
  }

  private fun cancelChildren(ev: MotionEvent) {
    val cancel = MotionEvent.obtain(ev)
    cancel.action = MotionEvent.ACTION_CANCEL
    super.dispatchTouchEvent(cancel)
    cancel.recycle()
  }

  // ---- the wet stroke -----------------------------------------------------------------------------------------------------------------------------------------------------------------

  private class Raw(val x: Float, val y: Float, val timeMs: Long, val pressure: Float, val tilt: Float, val orientation: Float)

  private fun collect(ev: MotionEvent, index: Int, vp: InkViewport): List<Raw> {
    val out = ArrayList<Raw>(ev.historySize + 1)
    for (h in 0 until ev.historySize) {
      out.add(Raw(vp.toContainerX(ev.getHistoricalX(index, h)), vp.toContainerY(ev.getHistoricalY(index, h)), ev.getHistoricalEventTime(h), ev.getHistoricalPressure(index, h),
        ev.getHistoricalAxisValue(MotionEvent.AXIS_TILT, index, h), ev.getHistoricalOrientation(index, h)))
    }
    out.add(Raw(vp.toContainerX(ev.getX(index)), vp.toContainerY(ev.getY(index)), ev.eventTime, ev.getPressure(index), ev.getAxisValue(MotionEvent.AXIS_TILT, index), ev.getOrientation(index)))
    return out
  }

  private fun input(s: InkSample): StrokeInput = StrokeInput().also { it.update(s.x, s.y, s.t, InputToolType.STYLUS, PORTABLE_UNIT_CM, s.pressure, s.tilt, s.orientation) }

  private fun brushFor(tool: InkToolKind, size: Float, argb: Int): Brush {
    val family = when (tool) { InkToolKind.MARKER -> StockBrushes.marker(); InkToolKind.HIGHLIGHTER -> StockBrushes.highlighter(); InkToolKind.PEN -> StockBrushes.pressurePen() }
    return Brush.createWithColorIntArgb(family, argb, size, brushEpsilon(size))
  }

  private fun strokeToView(vp: InkViewport): Matrix = Matrix().also { it.setValues(vp.strokeToViewValues()) }

  private fun beginStroke(ev: MotionEvent, index: Int) {
    predictor = predictor ?: MotionEventPredictor.newInstance(this)
    consume(ev, index, false)
  }

  /** Starts a stroke from [r] with the current tool, colour and size; null when the sample is refused or the library throws. */
  private fun openStroke(r: Raw, vp: InkViewport): Active? {
    val recorder = StrokeRecorder()
    val s = recorder.add(r.x, r.y, r.timeMs, r.pressure, r.tilt, r.orientation) ?: return null
    return try {
      val handle = strokesView.startStroke(input(s), brushFor(toolKind, brushSize, colourArgb), strokeToView(vp))
      val id = UUID.randomUUID().toString()
      val a = Active(id, handle, recorder, toolKind, brushSize, colourArgb, colourSet, System.currentTimeMillis() - (SystemClock.uptimeMillis() - r.timeMs))
      tracker.started(id, handle)
      active = a
      a
    } catch (e: RuntimeException) {
      null
    }
  }

  private fun consume(ev: MotionEvent, index: Int, up: Boolean) {
    val vp = viewport ?: return
    if (!up) predictor?.record(ev)
    val raws = collect(ev, index, vp)
    var batch = MutableStrokeInputBatch()
    var batchSize = 0
    try {
      for (i in raws.indices) {
        val r = raws[i]
        val lastOfUp = up && i == raws.lastIndex
        val current = active
        if (current == null) {
          val opened = openStroke(r, vp) ?: continue
          if (lastOfUp) finishActive(opened, opened.recorder.lastSample, false)
          continue
        }
        val fills = current.recorder.fillsOnNext
        val s = current.recorder.add(r.x, r.y, r.timeMs, r.pressure, r.tilt, r.orientation)
        if (s == null) {
          if (lastOfUp) { flush(current, batch, batchSize); batch = MutableStrokeInputBatch(); batchSize = 0; finishActive(current, current.recorder.lastSample, false) }
          continue
        }
        if (lastOfUp || fills) {
          flush(current, batch, batchSize)
          batch = MutableStrokeInputBatch(); batchSize = 0
          finishActive(current, s, fills && !lastOfUp)
          // The 12,000-point guard: the pen run continues as the next stroke, from the same sample.
          if (fills && !lastOfUp) openStroke(r, vp)
        } else {
          batch.add(InputToolType.STYLUS, s.x, s.y, s.t, PORTABLE_UNIT_CM, s.pressure, s.tilt, s.orientation)
          batchSize++
        }
      }
      val a = active
      if (a != null && !up) pushToLibrary(a, batch, batchSize, vp)
    } catch (e: RuntimeException) {
      abortActive("invalid")
    }
  }

  private fun flush(a: Active, batch: MutableStrokeInputBatch, size: Int) {
    if (size > 0) strokesView.addToStroke(batch, a.handle, MutableStrokeInputBatch())
  }

  /** Real samples plus the predicted tail (the prediction only ever lives in the wet layer). */
  private fun pushToLibrary(a: Active, batch: MutableStrokeInputBatch, size: Int, vp: InkViewport) {
    val predicted = MutableStrokeInputBatch()
    val pe = predictor?.predict()
    if (pe != null) {
      val minT = a.recorder.lastSample?.t ?: 0L
      for (h in 0..pe.historySize) {
        val hist = h < pe.historySize
        val x = if (hist) pe.getHistoricalX(h) else pe.x
        val y = if (hist) pe.getHistoricalY(h) else pe.y
        val time = if (hist) pe.getHistoricalEventTime(h) else pe.eventTime
        val p = if (hist) pe.getHistoricalPressure(h) else pe.pressure
        val tilt = if (hist) pe.getHistoricalAxisValue(MotionEvent.AXIS_TILT, h) else pe.getAxisValue(MotionEvent.AXIS_TILT)
        val o = if (hist) pe.getHistoricalOrientation(h) else pe.orientation
        val s = InkSamples.sanitize(vp.toContainerX(x), vp.toContainerY(y), time, a.recorder.origin, p, tilt, o, minT) ?: continue
        predicted.add(InputToolType.STYLUS, s.x, s.y, s.t, PORTABLE_UNIT_CM, s.pressure, s.tilt, s.orientation)
      }
      pe.recycle()
    }
    if (size > 0 || !predicted.isEmpty()) strokesView.addToStroke(batch, a.handle, predicted)
  }

  /** The pen lifted (or the stroke hit the point cap): finish in the library, tell JavaScript. [last] is the sample that finishes the library stroke. */
  private fun finishActive(a: Active, last: InkSample?, truncated: Boolean) {
    active = null
    if (last == null) { apply(tracker.cancel(a.id)); return }
    strokesView.finishStroke(input(last), a.handle)
    tracker.lifted(a.id)
    val p = a.recorder.toPortable()
    onStrokeFinished(
      mapOf(
        "strokeId" to a.id,
        "tool" to a.tool.portableTool,
        "brush" to a.tool.portableBrush,
        "size" to a.size.toDouble(),
        "colour" to if (a.colourSet) colourToJs(a.argb) else null,
        "startTime" to a.startEpochMs.toDouble(),
        "count" to p.count,
        "truncated" to truncated,
        "x" to p.x, "y" to p.y, "t" to p.t, "pressure" to p.pressure, "tilt" to p.tilt, "orientation" to p.orientation,
      ),
    )
  }

  private fun abortActive(reason: String) {
    val a = active ?: return
    active = null
    apply(tracker.cancel(a.id))
    onStrokeCancelled(mapOf("strokeId" to a.id, "reason" to reason))
  }

  private fun cancelActiveStroke(reason: String) = abortActive(reason)

  // ---- handoff --------------------------------------------------------------------------------------------------------------------------------------------------------------------------

  /** JavaScript painted the dry stroke. */
  fun ack(strokeId: String) = apply(tracker.ack(strokeId))

  /** JavaScript dropped the stroke (it could not commit it). */
  fun cancel(strokeId: String) {
    if (active?.id == strokeId) { active = null; activePointerId = -1; router.reset() }
    apply(tracker.cancel(strokeId))
  }

  fun owns(strokeId: String): Boolean = tracker.contains(strokeId)

  private fun apply(effects: List<HandoffEffect<InProgressStrokeId>>) {
    for (e in effects) when (e) {
      is HandoffEffect.CancelInProgress -> strokesView.cancelStroke(e.handle)
      is HandoffEffect.RemoveNow -> {
        pendingRemovals.remove(e.strokeId)?.let { removeCallbacks(it) }
        strokesView.removeFinishedStrokes(setOf(e.handle))
      }
      is HandoffEffect.RemoveAfter -> {
        val task = Runnable {
          pendingRemovals.remove(e.strokeId)
          (tracker.removalDue(e.strokeId) as? HandoffEffect.RemoveNow)?.let { strokesView.removeFinishedStrokes(setOf(it.handle)) }
        }
        pendingRemovals[e.strokeId] = task
        postDelayed(task, e.delayMs)
      }
    }
  }

  // ---- eraser gesture stream ------------------------------------------------------------------------------------------------------------------------------------------------------

  private fun emitEraser(phase: String, ev: MotionEvent, index: Int) {
    val vp = viewport
    val raws = if (vp == null || phase == "cancel") emptyList() else collect(ev, index, vp)
    onEraserGesture(
      mapOf(
        "phase" to phase,
        "x" to FloatArray(raws.size) { raws[it].x },
        "y" to FloatArray(raws.size) { raws[it].y },
        "t" to IntArray(raws.size) { (raws[it].timeMs - eraserOriginMs).coerceIn(0L, Int.MAX_VALUE.toLong()).toInt() },
        "pressure" to FloatArray(raws.size) { raws[it].pressure.coerceIn(0f, 1f) },
      ),
    )
  }

  // ---- lifecycle ------------------------------------------------------------------------------------------------------------------------------------------------------------------------

  fun destroy() {
    InkContainerRegistry.unregister(this)
    pendingRemovals.values.forEach { removeCallbacks(it) }
    pendingRemovals.clear()
    active = null
    for (e in tracker.clear()) {
      when (e) {
        is HandoffEffect.CancelInProgress -> strokesView.cancelStroke(e.handle)
        is HandoffEffect.RemoveNow -> strokesView.removeFinishedStrokes(setOf(e.handle))
        is HandoffEffect.RemoveAfter -> Unit
      }
    }
    strokesView.removeFinishedStrokesListener(finishedListener)
    router.reset()
  }

  override fun onDetachedFromWindow() {
    super.onDetachedFromWindow()
    if (active != null) abortActive("gesture")
    router.reset()
    activePointerId = -1
  }
}
