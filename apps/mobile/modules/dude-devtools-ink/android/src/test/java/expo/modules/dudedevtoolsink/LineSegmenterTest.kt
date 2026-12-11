package expo.modules.dudedevtoolsink

import org.junit.Assert.assertEquals
import org.junit.Test

class LineSegmenterTest {
  private fun stroke(id: String, x0: Float, y0: Float, x1: Float, y1: Float) =
    InputStroke(id, listOf(TimedPoint(x0, y0, 0), TimedPoint(x1, y1, 10)))

  @Test fun oneLineOfStrokesStaysOneLineInDrawingOrder() {
    val lines = LineSegmenter.split(listOf(stroke("a", 0f, 10f, 10f, 40f), stroke("b", 20f, 12f, 30f, 42f), stroke("c", 40f, 8f, 50f, 38f)))
    assertEquals(1, lines.size)
    assertEquals(listOf("a", "b", "c"), lines[0].strokes.map { it.id })
  }

  @Test fun strokesBelowAreAnotherLineAndLinesComeTopToBottom() {
    val lines = LineSegmenter.split(listOf(stroke("low", 0f, 200f, 50f, 230f), stroke("high", 0f, 10f, 50f, 40f), stroke("low2", 60f, 205f, 90f, 232f)))
    assertEquals(2, lines.size)
    assertEquals(listOf("high"), lines[0].strokes.map { it.id })
    assertEquals(listOf("low", "low2"), lines[1].strokes.map { it.id })
  }

  @Test fun theDotOfAnIJoinsItsWordEvenWhenItFloatsAboveIt() {
    // The word body spans y 20..60; the dot (y 8..12) sits 8 units above, inside the quarter-height slack of 10.
    val lines = LineSegmenter.split(listOf(stroke("body", 0f, 20f, 30f, 60f), stroke("dot", 12f, 8f, 14f, 12f)))
    assertEquals(1, lines.size)
    assertEquals(2, lines[0].strokes.size)
  }

  @Test fun aDistantDotIsAnotherLine() {
    val lines = LineSegmenter.split(listOf(stroke("body", 0f, 100f, 30f, 140f), stroke("far", 12f, 0f, 14f, 4f)))
    assertEquals(2, lines.size)
  }

  @Test fun aTallStrokeJoinsTheLineItOverlapsMost() {
    val lines = LineSegmenter.split(listOf(stroke("l1", 0f, 0f, 50f, 30f), stroke("l2", 0f, 100f, 50f, 130f), stroke("tall", 60f, 90f, 70f, 125f)))
    assertEquals(2, lines.size)
    assertEquals(listOf("l2", "tall"), lines[1].strokes.map { it.id })
  }

  @Test fun theBoxGrowsWithEveryStrokeAndTheLineCountIsCapped() {
    val lines = LineSegmenter.split(listOf(stroke("a", 0f, 10f, 10f, 40f), stroke("b", 30f, 12f, 60f, 44f)))
    assertEquals(0f, lines[0].left, 0f)
    assertEquals(60f, lines[0].right, 0f)
    assertEquals(10f, lines[0].top, 0f)
    assertEquals(44f, lines[0].bottom, 0f)
    val many = (0 until LineSegmenter.MAX_LINES + 20).map { stroke("s$it", 0f, it * 1000f, 10f, it * 1000f + 10f) }
    assertEquals(LineSegmenter.MAX_LINES, LineSegmenter.split(many).size)
  }

  @Test fun noStrokesGiveNoLines() {
    assertEquals(0, LineSegmenter.split(emptyList()).size)
  }
}
