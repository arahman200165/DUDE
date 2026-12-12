package expo.modules.dudedevtoolspdf

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class RangeParserTest {
  private fun ok(query: String?, total: Long): ByteRange.Satisfiable = RangeParser.parse(query, total) as ByteRange.Satisfiable

  @Test fun inclusiveEndIsTheLastByteServed() {
    val range = ok("b=0&e=9", 100)
    assertEquals(0L, range.start); assertEquals(9L, range.end); assertEquals(10L, range.length); assertEquals(100L, range.total)
  }

  @Test fun theEndIsClampedToTheFile() {
    val range = ok("b=90&e=999", 100)
    assertEquals(99L, range.end); assertEquals(10L, range.length)
  }

  @Test fun noEndMeansToTheEndOfTheFile() { assertEquals(99L, ok("b=50", 100).end) }

  @Test fun parametersMayComeInAnyOrderAndAlongsideOthers() {
    val range = ok("x=1&e=19&b=10", 100)
    assertEquals(10L, range.start); assertEquals(19L, range.end)
  }

  @Test fun theLastByteAndAOneByteFile() {
    assertEquals(1L, ok("b=99&e=99", 100).length)
    assertEquals(1L, ok("b=0&e=0", 1).length)
  }

  @Test fun beginAtOrPastTheEndIsUnsatisfiable() {
    assertEquals(ByteRange.Unsatisfiable, RangeParser.parse("b=100&e=110", 100))
    assertEquals(ByteRange.Unsatisfiable, RangeParser.parse("b=5000", 100))
    assertEquals(ByteRange.Unsatisfiable, RangeParser.parse("b=0&e=0", 0))
  }

  @Test fun anEndBeforeTheBeginIsUnsatisfiable() { assertEquals(ByteRange.Unsatisfiable, RangeParser.parse("b=10&e=9", 100)) }

  @Test fun missingOrNonDecimalValuesAreMalformed() {
    for (query in listOf(null, "", "e=9", "b=", "b=-1", "b=1.5", "b=0x10", "b=+1", "b= 1", "b=1&e=", "b=1&e=-5", "b=1&e=abc", "b=%31", "b=1234567890123456")) {
      assertEquals("query: $query", ByteRange.Malformed, RangeParser.parse(query, 100))
    }
  }

  @Test fun aHugeSpanIsRefusedNotTruncated() {
    assertEquals(ByteRange.Malformed, RangeParser.parse("b=0&e=${RangeParser.MAX_SPAN_BYTES}", RangeParser.MAX_SPAN_BYTES * 2))
    assertTrue(RangeParser.parse("b=0&e=${RangeParser.MAX_SPAN_BYTES - 1}", RangeParser.MAX_SPAN_BYTES * 2) is ByteRange.Satisfiable)
  }

  @Test fun aRangeHeaderIsNotConsulted() {
    // There is no header input at all: a header-only request (no query) is malformed rather than served whole.
    assertEquals(ByteRange.Malformed, RangeParser.parse(null, 100))
  }

  @Test fun queryValueTakesTheExactName() {
    assertEquals("5", RangeParser.queryValue("b=5&e=6", "b"))
    assertNull(RangeParser.queryValue("bb=5", "b"))
    assertNull(RangeParser.queryValue("=5", "b"))
    assertNull(RangeParser.queryValue(null, "b"))
  }
}
