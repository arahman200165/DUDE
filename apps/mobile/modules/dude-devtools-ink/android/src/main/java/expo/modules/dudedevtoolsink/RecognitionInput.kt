package expo.modules.dudedevtoolsink

/** One sample of a stroke for the recognizer: container coordinates and a timestamp in milliseconds that never decreases over the whole input. */
class TimedPoint(val x: Float, val y: Float, val tMs: Long)

/** One stroke, points in drawing order. */
class InputStroke(val id: String, val points: List<TimedPoint>) {
  val minX: Float get() = points.minOf { it.x }
  val maxX: Float get() = points.maxOf { it.x }
  val minY: Float get() = points.minOf { it.y }
  val maxY: Float get() = points.maxOf { it.y }
}

/** A whole container's strokes in drawing order plus the size of its writing area (CSS pixels of the container). */
class RecognitionInput(val strokes: List<InputStroke>, val width: Float, val height: Float)

/** The request was refused before anything reached the recognizer. `code` is a closed word (`invalid`, `too-large`, `empty`), never content. */
class RecognitionInputException(val code: String, message: String) : Exception(message)

/** Bounds on a request. They repeat the bridge's (`BRIDGE_RECOGNIZE_*` of `@dude-devtools/savesphere`) and the ink package's limits, so a stroke set the page could build is never refused here. */
object RecognitionInputLimits {
  const val MAX_JSON_CHARS = 6 * 1024 * 1024
  const val MAX_STROKES = 4_000
  const val MAX_POINTS_PER_STROKE = 12_000
  const val MAX_TOTAL_POINTS = 200_000
  const val MAX_ID_CHARS = 128
  const val MAX_SIDE = 1_000_000.0
  const val MAX_COORDINATE = 1_000_000.0
  const val MAX_GAP_MS = 600_000.0
  const val MAX_TIME = 1.0e15
}

/**
 * Validates the JSON the WebView's stroke set travelled as (`{"strokes":[{"id","x","y","t","startTime"}],"width","height"}`; columns of equal length, `t` whole milliseconds since the stroke's
 * first sample that never decrease, `startTime` the stroke's start on the writing session's clock) and maps it to [RecognitionInput]. Pure: no Android and no ML Kit class.
 *
 * Timestamps: every point's time is `startTime + t` relative to the first stroke's start, and a stroke that starts before the previous stroke's last sample is moved to start there, because the
 * recognizer reads time as monotone over the whole ink. Strokes are sorted by `startTime` (stable). Anything else wrong is refused with a closed code and never half-used.
 */
object RecognitionInputParser {
  fun parse(json: String): RecognitionInput {
    val root = try {
      MiniJson.parse(json, RecognitionInputLimits.MAX_JSON_CHARS)
    } catch (e: JsonException) {
      throw RecognitionInputException(if (json.length > RecognitionInputLimits.MAX_JSON_CHARS) "too-large" else "invalid", "the request is not valid JSON")
    }
    val obj = root as? Map<*, *> ?: throw invalid("the request must be an object")
    if (obj.keys.any { it != "strokes" && it != "width" && it != "height" }) throw invalid("the request has an unknown field")
    val width = side(obj["width"], "width")
    val height = side(obj["height"], "height")
    val rawStrokes = obj["strokes"] as? List<*> ?: throw invalid("strokes must be an array")
    if (rawStrokes.isEmpty()) throw RecognitionInputException("empty", "there are no strokes")
    if (rawStrokes.size > RecognitionInputLimits.MAX_STROKES) throw RecognitionInputException("too-large", "too many strokes")

    class Raw(val id: String, val startTime: Double, val x: List<Double>, val y: List<Double>, val t: List<Double>)
    var total = 0
    val raws = ArrayList<Raw>(rawStrokes.size)
    val seen = HashSet<String>()
    for (item in rawStrokes) {
      val s = item as? Map<*, *> ?: throw invalid("a stroke must be an object")
      if (s.keys.any { it != "id" && it != "x" && it != "y" && it != "t" && it != "startTime" }) throw invalid("a stroke has an unknown field")
      val id = s["id"] as? String
      if (id == null || id.isEmpty() || id.length > RecognitionInputLimits.MAX_ID_CHARS) throw invalid("a stroke needs an id")
      if (!seen.add(id)) throw invalid("a stroke id repeats")
      val startTime = s["startTime"] as? Double ?: throw invalid("a stroke needs a start time")
      if (startTime < 0.0 || startTime > RecognitionInputLimits.MAX_TIME) throw invalid("a start time is out of range")
      val x = column(s["x"], RecognitionInputLimits.MAX_COORDINATE)
      val y = column(s["y"], RecognitionInputLimits.MAX_COORDINATE)
      val t = column(s["t"], RecognitionInputLimits.MAX_TIME)
      if (x.isEmpty() || x.size != y.size || x.size != t.size) throw invalid("a stroke's columns must be equal and not empty")
      total += x.size
      if (total > RecognitionInputLimits.MAX_TOTAL_POINTS) throw RecognitionInputException("too-large", "too many points")
      var previous = 0.0
      for (value in t) {
        if (value != Math.floor(value) || value < previous || value - previous > RecognitionInputLimits.MAX_GAP_MS) throw invalid("times must be whole milliseconds that never decrease")
        previous = value
      }
      raws.add(Raw(id, startTime, x, y, t))
    }
    val ordered = raws.sortedBy { it.startTime }
    val origin = ordered.first().startTime
    var floorMs = 0L
    val strokes = ArrayList<InputStroke>(ordered.size)
    for (raw in ordered) {
      var offset = Math.round(raw.startTime - origin)
      if (offset < floorMs) offset = floorMs
      val points = ArrayList<TimedPoint>(raw.x.size)
      for (k in raw.x.indices) {
        val at = offset + raw.t[k].toLong()
        points.add(TimedPoint(raw.x[k].toFloat(), raw.y[k].toFloat(), at))
        floorMs = at
      }
      strokes.add(InputStroke(raw.id, points))
    }
    return RecognitionInput(strokes, width, height)
  }

  private fun invalid(message: String) = RecognitionInputException("invalid", message)

  private fun side(value: Any?, name: String): Float {
    val number = value as? Double ?: throw invalid("$name must be a number")
    if (number <= 0.0 || number > RecognitionInputLimits.MAX_SIDE) throw invalid("$name is out of range")
    return number.toFloat()
  }

  private fun column(value: Any?, limit: Double): List<Double> {
    val list = value as? List<*> ?: throw invalid("a column must be an array")
    if (list.size > RecognitionInputLimits.MAX_POINTS_PER_STROKE) throw RecognitionInputException("too-large", "a stroke has too many points")
    val out = ArrayList<Double>(list.size)
    for (item in list) {
      val number = item as? Double ?: throw invalid("a column holds only numbers")
      if (!number.isFinite() || Math.abs(number) > limit) throw invalid("a number is out of range")
      out.add(number)
    }
    return out
  }
}
