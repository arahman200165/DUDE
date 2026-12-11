package expo.modules.dudedevtoolsink

/** The tool palette values of the `tool` prop and the portable tool/brush names of PD-219 (`pen` and `highlighter` tools; `pressure-pen`, `marker` and `highlighter` brush families). */
enum class InkToolKind(val propValue: String, val portableTool: String, val portableBrush: String) {
  PEN("pen", "pen", "pressure-pen"),
  MARKER("marker", "pen", "marker"),
  HIGHLIGHTER("highlighter", "highlighter", "highlighter");

  companion object {
    /** An unknown value falls back to the pen, never to a crash. */
    fun parse(value: String?): InkToolKind = values().firstOrNull { it.propValue == value } ?: PEN
  }
}

/** The wet colour when JavaScript passes none (`auto` is resolved by the JS side to an explicit colour; this is only the defensive default): opaque black. */
const val DEFAULT_WET_ARGB: Int = 0xFF000000.toInt()

const val MIN_BRUSH_SIZE: Float = 0.1f
const val MAX_BRUSH_SIZE: Float = 256f
const val DEFAULT_BRUSH_SIZE: Float = 2.4f

/** An unsigned (or signed) ARGB number from JavaScript to the Int `Brush.createWithColorIntArgb` takes; null, NaN and infinities give the default. */
fun colourFromJs(value: Double?): Int {
  if (value == null || !value.isFinite()) return DEFAULT_WET_ARGB
  return (value.toLong() and 0xFFFFFFFFL).toInt()
}

/** Back to the unsigned number JavaScript passed, for the `colour` field of the finished-stroke event (null when none was set). */
fun colourToJs(argb: Int?): Double? = argb?.let { (it.toLong() and 0xFFFFFFFFL).toDouble() }

fun clampBrushSize(value: Double?): Float {
  if (value == null || !value.isFinite()) return DEFAULT_BRUSH_SIZE
  return value.toFloat().coerceIn(MIN_BRUSH_SIZE, MAX_BRUSH_SIZE)
}

/** The brush epsilon the spike used: the smaller of 0.1 and a quarter of the size. */
fun brushEpsilon(size: Float): Float = minOf(0.1f, size * 0.25f)
