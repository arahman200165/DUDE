package expo.modules.dudedevtoolsink

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test

class MiniJsonTest {
  private fun refuses(text: String, max: Int = 1000) {
    try {
      MiniJson.parse(text, max)
      fail("accepted: $text")
    } catch (e: JsonException) {
      assertTrue(e.message!!.isNotEmpty())
    }
  }

  @Test fun parsesObjectsArraysStringsNumbersAndLiterals() {
    val value = MiniJson.parse("""{"a":[1,-2.5e1,true,false,null],"b":"x\n\u0041\"","c":{}}""", 1000) as Map<*, *>
    assertEquals(listOf(1.0, -25.0, true, false, null), value["a"])
    assertEquals("x\nA\"", value["b"])
    assertEquals(emptyMap<String, Any?>(), value["c"])
  }

  @Test fun refusesTrailingTextBadNumbersAndBadStrings() {
    refuses("1 2")
    refuses("{\"a\":1,}")
    refuses("[1,]")
    refuses("01")
    refuses("+1")
    refuses("1.")
    refuses("NaN")
    refuses("\"unterminated")
    refuses("\"bad\\q\"")
    refuses("\"\\u12\"")
    refuses("\"tab\there\"")
    refuses("{\"a\":1,\"a\":2}")
    refuses("")
    refuses("{")
  }

  @Test fun refusesDeepNestingAndOversizeText() {
    refuses("[".repeat(MiniJson.MAX_DEPTH + 2) + "]".repeat(MiniJson.MAX_DEPTH + 2), 1000)
    refuses("[" + "1,".repeat(600) + "1]", 100)
  }

  @Test fun refusesANumberThatOverflows() {
    refuses("1e999")
  }
}
