package expo.modules.dudedevtoolsink

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class StrokeRecorderTest {
  private val halfPi = (Math.PI / 2).toFloat()
  private val twoPi = (2 * Math.PI).toFloat()

  @Test fun theCapIs12000PointsAsInThePlan() {
    assertEquals(12000, MAX_POINTS_PER_STROKE)
  }

  @Test fun timeIsMillisecondsSinceTheFirstSample() {
    val r = StrokeRecorder()
    r.add(0f, 0f, 1000L, 0.5f, 0.1f, 0.2f)
    r.add(1f, 1f, 1004L, 0.5f, 0.1f, 0.2f)
    r.add(2f, 2f, 1012L, 0.5f, 0.1f, 0.2f)
    assertEquals(listOf(0, 4, 12), r.toPortable().t.toList())
    assertEquals(1000L, r.origin)
  }

  @Test fun timeNeverGoesBack() {
    val r = StrokeRecorder()
    r.add(0f, 0f, 100L, 0.5f, 0f, 0f)
    r.add(1f, 0f, 110L, 0.5f, 0f, 0f)
    r.add(2f, 0f, 105L, 0.5f, 0f, 0f)
    assertEquals(listOf(0, 10, 10), r.toPortable().t.toList())
  }

  @Test fun valuesAreClampedToThePortableRanges() {
    val r = StrokeRecorder()
    val s = r.add(1f, 2f, 0L, 1.5f, 3f, -0.5f)!!
    assertEquals(1f, s.pressure, 0f)
    assertEquals(halfPi, s.tilt, 1e-6f)
    assertEquals(twoPi - 0.5f, s.orientation, 1e-5f)
    val low = r.add(1f, 2f, 1L, -2f, -1f, 7f)!!
    assertEquals(0f, low.pressure, 0f)
    assertEquals(0f, low.tilt, 0f)
    assertTrue(low.orientation >= 0f && low.orientation < twoPi)
    assertEquals(7f - twoPi, low.orientation, 1e-5f)
  }

  @Test fun nonFiniteSamplesAreRefusedAndDoNotCount() {
    val r = StrokeRecorder()
    assertNull(r.add(Float.NaN, 0f, 0L, 0.5f, 0f, 0f))
    assertNull(r.add(0f, Float.POSITIVE_INFINITY, 0L, 0.5f, 0f, 0f))
    assertNull(r.add(0f, 0f, 0L, Float.NaN, 0f, 0f))
    assertNull(r.add(0f, 0f, 0L, 0.5f, Float.NaN, 0f))
    assertNull(r.add(0f, 0f, 0L, 0.5f, 0f, Float.NaN))
    assertEquals(0, r.size)
    assertNotNull(r.add(0f, 0f, 5L, 0.5f, 0f, 0f))
    assertEquals(1, r.size)
    assertEquals(5L, r.origin)
  }

  @Test fun theRecorderStopsAtTheCapAndSaysWhichSampleFillsIt() {
    val r = StrokeRecorder(maxPoints = 5)
    for (i in 0 until 4) {
      assertFalse("sample $i does not fill the stroke", r.fillsOnNext)
      assertNotNull(r.add(i.toFloat(), 0f, i.toLong(), 0.5f, 0f, 0f))
    }
    assertEquals(4, r.size)
    assertTrue("the fifth sample fills it", r.fillsOnNext)
    assertFalse(r.isFull)
    assertNotNull(r.add(4f, 0f, 4L, 0.5f, 0f, 0f))
    assertTrue(r.isFull)
    assertNull(r.add(5f, 0f, 5L, 0.5f, 0f, 0f))
    assertEquals(5, r.size)
    assertEquals(5, r.toPortable().count)
  }

  @Test fun aFullSizeStrokeHolds12000PointsAndRefusesThe12001st() {
    val r = StrokeRecorder()
    for (i in 0 until MAX_POINTS_PER_STROKE) assertNotNull(r.add(i * 0.01f, 0f, i.toLong(), 0.5f, 0f, 0f))
    assertTrue(r.isFull)
    assertNull(r.add(0f, 0f, 99999L, 0.5f, 0f, 0f))
    val p = r.toPortable()
    assertEquals(MAX_POINTS_PER_STROKE, p.count)
    assertEquals(MAX_POINTS_PER_STROKE - 1, p.t[MAX_POINTS_PER_STROKE - 1])
  }

  @Test fun columnsAreEqualLengthAndKeepTheInputValues() {
    val r = StrokeRecorder()
    r.add(1.5f, 2.5f, 10L, 0.25f, 0.5f, 1f)
    r.add(3.5f, 4.5f, 18L, 0.75f, 0.6f, 2f)
    val p = r.toPortable()
    assertEquals(listOf(1.5f, 3.5f), p.x.toList())
    assertEquals(listOf(2.5f, 4.5f), p.y.toList())
    assertEquals(listOf(0, 8), p.t.toList())
    assertEquals(listOf(0.25f, 0.75f), p.pressure.toList())
    assertEquals(listOf(0.5f, 0.6f), p.tilt.toList())
    assertEquals(listOf(1f, 2f), p.orientation.toList())
    assertEquals(2, p.count)
  }

  @Test fun sanitizeHonoursAMinimumTime() {
    val s = InkSamples.sanitize(0f, 0f, 105L, 100L, 0.5f, 0f, 0f, minT = 20L)!!
    assertEquals(20L, s.t)
  }
}
