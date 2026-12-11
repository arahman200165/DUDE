package expo.modules.dudedevtoolsink

import org.junit.Assert.assertEquals
import org.junit.Assert.fail
import org.junit.Test

class RecognitionInputTest {
  private fun stroke(id: String, start: Number, x: String = "[0,10,20]", y: String = "[0,1,2]", t: String = "[0,5,9]") =
    """{"id":"$id","startTime":$start,"x":$x,"y":$y,"t":$t}"""

  private fun request(vararg strokes: String, width: Number = 600, height: Number = 300) = """{"strokes":[${strokes.joinToString(",")}],"width":$width,"height":$height}"""

  private fun codeOf(json: String): String {
    try {
      RecognitionInputParser.parse(json)
    } catch (e: RecognitionInputException) {
      return e.code
    }
    fail("accepted")
    return ""
  }

  @Test fun mapsStrokesToTimedPointsRelativeToTheFirstStroke() {
    val input = RecognitionInputParser.parse(request(stroke("a", 1_000_000), stroke("b", 1_000_100, x = "[5]", y = "[6]", t = "[0]")))
    assertEquals(600f, input.width, 0f)
    assertEquals(300f, input.height, 0f)
    assertEquals(listOf("a", "b"), input.strokes.map { it.id })
    assertEquals(listOf(0L, 5L, 9L), input.strokes[0].points.map { it.tMs })
    assertEquals(listOf(100L), input.strokes[1].points.map { it.tMs })
    assertEquals(10f, input.strokes[0].points[1].x, 0f)
    assertEquals(2f, input.strokes[0].points[2].y, 0f)
  }

  @Test fun sortsByStartTimeAndKeepsTimeMonotoneAcrossStrokes() {
    // "b" is listed first but started later; "c" starts before "a" ended (its start is moved to the last sample).
    val input = RecognitionInputParser.parse(request(stroke("b", 50), stroke("a", 0), stroke("c", 3)))
    assertEquals(listOf("a", "c", "b"), input.strokes.map { it.id })
    val times = input.strokes.flatMap { s -> s.points.map { it.tMs } }
    assertEquals(times.sorted(), times)
    assertEquals(9L, input.strokes[1].points.first().tMs)
  }

  @Test fun refusesAnEmptyRequestAndTooManyStrokesOrPoints() {
    assertEquals("empty", codeOf("""{"strokes":[],"width":1,"height":1}"""))
    val many = (0..RecognitionInputLimits.MAX_STROKES).joinToString(",") { stroke("s$it", it) }
    assertEquals("too-large", codeOf("""{"strokes":[$many],"width":1,"height":1}"""))
    val long = "[" + (0..RecognitionInputLimits.MAX_POINTS_PER_STROKE).joinToString(",") { "1" } + "]"
    assertEquals("too-large", codeOf(request(stroke("a", 0, x = long, y = long, t = long))))
  }

  @Test fun refusesTheTotalPointCap() {
    val pointsEach = RecognitionInputLimits.MAX_POINTS_PER_STROKE
    val column = "[" + (0 until pointsEach).joinToString(",") { "1" } + "]"
    val strokes = (0..RecognitionInputLimits.MAX_TOTAL_POINTS / pointsEach).map { stroke("s$it", it, x = column, y = column, t = column) }
    assertEquals("too-large", codeOf(request(*strokes.toTypedArray())))
  }

  @Test fun refusesMalformedShapes() {
    assertEquals("invalid", codeOf("not json"))
    assertEquals("invalid", codeOf("[]"))
    assertEquals("invalid", codeOf("""{"strokes":[],"width":1,"height":1,"extra":1}"""))
    assertEquals("invalid", codeOf(request(stroke("a", 0, y = "[0,1]"))))
    assertEquals("invalid", codeOf(request(stroke("a", 0, x = "[]", y = "[]", t = "[]"))))
    assertEquals("invalid", codeOf(request(stroke("a", 0), stroke("a", 1))))
    assertEquals("invalid", codeOf(request("""{"id":"","startTime":0,"x":[1],"y":[1],"t":[0]}""")))
    assertEquals("invalid", codeOf(request("""{"id":"a","startTime":0,"x":[1],"y":[1],"t":[0],"pressure":[1]}""")))
    assertEquals("invalid", codeOf(request(stroke("a", -1))))
    assertEquals("invalid", codeOf(request(stroke("a", 0), width = 0)))
    assertEquals("invalid", codeOf(request(stroke("a", 0), height = -5)))
    assertEquals("invalid", codeOf(request(stroke("a", 0, x = "[1e9,1,1]"))))
    assertEquals("invalid", codeOf(request(stroke("a", 0, x = "[\"1\",1,1]"))))
    assertEquals("invalid", codeOf("""{"strokes":"x","width":1,"height":1}"""))
  }

  @Test fun refusesTimesThatDecreaseAreFractionalOrJumpTooFar() {
    assertEquals("invalid", codeOf(request(stroke("a", 0, t = "[0,5,4]"))))
    assertEquals("invalid", codeOf(request(stroke("a", 0, t = "[0,1.5,2]"))))
    assertEquals("invalid", codeOf(request(stroke("a", 0, t = "[0,700000,700001]"))))
    assertEquals("invalid", codeOf(request(stroke("a", 0, t = "[-1,0,1]"))))
  }

  @Test fun anOversizeTextIsTooLarge() {
    assertEquals("too-large", codeOf(" ".repeat(RecognitionInputLimits.MAX_JSON_CHARS + 1)))
  }
}
