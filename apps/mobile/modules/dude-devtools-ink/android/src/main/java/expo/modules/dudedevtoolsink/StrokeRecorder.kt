package expo.modules.dudedevtoolsink

/** The flood guard: a stroke holds at most this many points (the PD-219 split rule, `INK_LIMITS.maxPointsPerStroke`). A longer pen run continues as the next stroke. */
const val MAX_POINTS_PER_STROKE: Int = 12000

private const val HALF_PI = (Math.PI / 2.0).toFloat()
private const val TWO_PI = (2.0 * Math.PI).toFloat()

/** One accepted sample in container units (CSS pixels relative to the rect origin), with the values clamped to what the portable codec encodes. */
class InkSample(val x: Float, val y: Float, val t: Long, val pressure: Float, val tilt: Float, val orientation: Float)

object InkSamples {
  /**
   * Clamps a raw input to the portable ranges: pressure 0 to 1, tilt 0 to PI/2, orientation 0 to 2 PI (a negative angle wraps), time a non-negative whole millisecond that never goes back
   * (`minT`). A sample with a non-finite position, time or any non-finite channel is refused (null): the TypeScript codec throws on non-finite values, and one bad sample must not lose a stroke.
   */
  fun sanitize(x: Float, y: Float, eventTimeMs: Long, originMs: Long, pressure: Float, tilt: Float, orientation: Float, minT: Long = 0L): InkSample? {
    if (!x.isFinite() || !y.isFinite()) return null
    val p = if (pressure.isFinite()) pressure.coerceIn(0f, 1f) else return null
    val ti = if (tilt.isFinite()) tilt.coerceIn(0f, HALF_PI) else return null
    if (!orientation.isFinite()) return null
    var o = orientation % TWO_PI
    if (o < 0f) o += TWO_PI
    if (o >= TWO_PI) o = 0f
    return InkSample(x, y, maxOf(minT, eventTimeMs - originMs, 0L), p, ti, o)
  }
}

/** The finished stroke in the portable column form (PD-219: x, y, time, pressure, tilt, orientation); JavaScript packs it with `packStrokeData`. */
class PortableStroke(val x: FloatArray, val y: FloatArray, val t: IntArray, val pressure: FloatArray, val tilt: FloatArray, val orientation: FloatArray) {
  val count: Int get() = x.size
}

/** Accumulates the samples of one stroke up to [maxPoints]. Plain Kotlin, so the JVM tests cover the cap and the sanitising. */
class StrokeRecorder(private val maxPoints: Int = MAX_POINTS_PER_STROKE) {
  private var xs = FloatArray(256)
  private var ys = FloatArray(256)
  private var ts = IntArray(256)
  private var ps = FloatArray(256)
  private var tilts = FloatArray(256)
  private var os = FloatArray(256)
  private var n = 0
  private var originMs = Long.MIN_VALUE

  val size: Int get() = n
  val isFull: Boolean get() = n >= maxPoints
  /** Whether adding one more accepted sample would fill the stroke: the sample that does is the one that finishes it. */
  val fillsOnNext: Boolean get() = n + 1 >= maxPoints
  val lastSample: InkSample?
    get() = if (n == 0) null else InkSample(xs[n - 1], ys[n - 1], ts[n - 1].toLong(), ps[n - 1], tilts[n - 1], os[n - 1])
  /** The event time (ms) of the first sample, the origin of every `t`. */
  val origin: Long get() = originMs

  /** Sanitises and appends a sample (container units). Null when refused (non-finite, or the stroke is full); the first accepted sample sets the time origin. */
  fun add(x: Float, y: Float, eventTimeMs: Long, pressure: Float, tilt: Float, orientation: Float): InkSample? {
    if (isFull) return null
    val origin = if (n == 0) eventTimeMs else originMs
    val s = InkSamples.sanitize(x, y, eventTimeMs, origin, pressure, tilt, orientation, if (n == 0) 0L else ts[n - 1].toLong()) ?: return null
    if (s.t > Int.MAX_VALUE) return null
    if (n == 0) originMs = eventTimeMs
    if (n == xs.size) grow()
    xs[n] = s.x; ys[n] = s.y; ts[n] = s.t.toInt(); ps[n] = s.pressure; tilts[n] = s.tilt; os[n] = s.orientation
    n++
    return s
  }

  private fun grow() {
    val c = xs.size * 2
    xs = xs.copyOf(c); ys = ys.copyOf(c); ts = ts.copyOf(c); ps = ps.copyOf(c); tilts = tilts.copyOf(c); os = os.copyOf(c)
  }

  fun toPortable(): PortableStroke = PortableStroke(xs.copyOf(n), ys.copyOf(n), ts.copyOf(n), ps.copyOf(n), tilts.copyOf(n), os.copyOf(n))
}
