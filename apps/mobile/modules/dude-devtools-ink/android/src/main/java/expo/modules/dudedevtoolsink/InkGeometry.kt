package expo.modules.dudedevtoolsink

/** The portable unit length (PD-219): one container unit is one CSS pixel at 96 dpi, in centimetres. The wet layer sets it itself; `InProgressStrokesView` would derive 2.54/160 from the display's xdpi. */
const val PORTABLE_UNIT_CM: Float = 2.54f / 96f

/** The ink container's rect in the WebView's CSS pixels, as the editor page reports it. */
data class InkRect(val x: Double, val y: Double, val width: Double, val height: Double) {
  val isValid: Boolean get() = x.isFinite() && y.isFinite() && width.isFinite() && height.isFinite() && width > 0.0 && height > 0.0
}

/**
 * The container rect together with the device pixel ratio the WebView uses. View pixels are CSS pixels times the ratio; strokes are built in container units (CSS pixels relative to the rect's origin)
 * and drawn through the stroke-to-view matrix `scale(pixelRatio) + translate(rect origin in view pixels)`.
 */
class InkViewport(rect: InkRect, pixelRatio: Double) {
  val pixelRatio: Float = pixelRatio.toFloat()
  val leftPx: Float = (rect.x * pixelRatio).toFloat()
  val topPx: Float = (rect.y * pixelRatio).toFloat()
  val rightPx: Float = ((rect.x + rect.width) * pixelRatio).toFloat()
  val bottomPx: Float = ((rect.y + rect.height) * pixelRatio).toFloat()

  /** Whether a view-pixel point is inside the rect (left and top edges inclusive, right and bottom exclusive, as `RectF.contains`). */
  fun containsPx(xPx: Float, yPx: Float): Boolean = xPx >= leftPx && xPx < rightPx && yPx >= topPx && yPx < bottomPx

  fun toContainerX(xPx: Float): Float = (xPx - leftPx) / pixelRatio
  fun toContainerY(yPx: Float): Float = (yPx - topPx) / pixelRatio

  /** `android.graphics.Matrix.setValues` order: scale x, skew x, translate x, skew y, scale y, translate y, 0, 0, 1. */
  fun strokeToViewValues(): FloatArray = floatArrayOf(pixelRatio, 0f, leftPx, 0f, pixelRatio, topPx, 0f, 0f, 1f)

  companion object {
    /** A viewport only for a usable rect and a positive finite ratio (a page reports 0 by 0 while it lays out). */
    fun of(rect: InkRect?, pixelRatio: Double): InkViewport? {
      if (rect == null || !rect.isValid || !pixelRatio.isFinite() || pixelRatio <= 0.0 || pixelRatio > 16.0) return null
      return InkViewport(rect, pixelRatio)
    }
  }
}
