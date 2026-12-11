package expo.modules.dudedevtoolsink

/** The text is not JSON this parser accepts (or is over a limit). `message` never carries the offending text. */
class JsonException(message: String) : Exception(message)

/**
 * A strict, small JSON reader for the handwriting recognition request (32-SS4, Milestone 973). The JVM unit tests cannot use `org.json` (Android stubs it), so the pure validation of a stroke set
 * parses with this. It returns `Map<String, Any?>`, `List<Any?>`, `String`, `Double`, `Boolean` and `null`, refuses trailing text, a nesting over `MAX_DEPTH`, and a text over `maxChars`; it
 * never evaluates anything. Numbers are plain JSON numbers (no `NaN`, no `Infinity`, no leading `+`).
 */
object MiniJson {
  const val MAX_DEPTH = 8

  fun parse(text: String, maxChars: Int): Any? {
    if (text.length > maxChars) throw JsonException("the text is over the size limit")
    val reader = Reader(text)
    reader.skipSpace()
    val value = reader.value(0)
    reader.skipSpace()
    if (!reader.atEnd()) throw JsonException("unexpected text after the value")
    return value
  }

  private class Reader(private val s: String) {
    private var i = 0

    fun atEnd() = i >= s.length

    fun skipSpace() {
      while (i < s.length && (s[i] == ' ' || s[i] == '\t' || s[i] == '\n' || s[i] == '\r')) i++
    }

    private fun fail(message: String): Nothing = throw JsonException(message)

    fun value(depth: Int): Any? {
      if (depth > MAX_DEPTH) fail("nested too deeply")
      if (atEnd()) fail("unexpected end")
      return when (val c = s[i]) {
        '{' -> obj(depth)
        '[' -> arr(depth)
        '"' -> str()
        't' -> literal("true", true)
        'f' -> literal("false", false)
        'n' -> literal("null", null)
        else -> if (c == '-' || c in '0'..'9') num() else fail("unexpected character")
      }
    }

    private fun literal(word: String, result: Any?): Any? {
      if (!s.startsWith(word, i)) fail("unexpected character")
      i += word.length
      return result
    }

    private fun obj(depth: Int): Map<String, Any?> {
      i++
      val out = LinkedHashMap<String, Any?>()
      skipSpace()
      if (!atEnd() && s[i] == '}') { i++; return out }
      while (true) {
        skipSpace()
        if (atEnd() || s[i] != '"') fail("expected a key")
        val key = str()
        skipSpace()
        if (atEnd() || s[i] != ':') fail("expected a colon")
        i++
        skipSpace()
        if (out.containsKey(key)) fail("duplicate key")
        out[key] = value(depth + 1)
        skipSpace()
        if (atEnd()) fail("unexpected end")
        if (s[i] == ',') { i++; continue }
        if (s[i] == '}') { i++; return out }
        fail("expected a comma or a closing brace")
      }
    }

    private fun arr(depth: Int): List<Any?> {
      i++
      val out = ArrayList<Any?>()
      skipSpace()
      if (!atEnd() && s[i] == ']') { i++; return out }
      while (true) {
        skipSpace()
        out.add(value(depth + 1))
        skipSpace()
        if (atEnd()) fail("unexpected end")
        if (s[i] == ',') { i++; continue }
        if (s[i] == ']') { i++; return out }
        fail("expected a comma or a closing bracket")
      }
    }

    private fun str(): String {
      i++
      val sb = StringBuilder()
      while (true) {
        if (atEnd()) fail("unterminated string")
        val c = s[i++]
        when {
          c == '"' -> return sb.toString()
          c == '\\' -> {
            if (atEnd()) fail("unterminated string")
            when (val e = s[i++]) {
              '"', '\\', '/' -> sb.append(e)
              'b' -> sb.append('\b')
              'f' -> sb.append('\u000c')
              'n' -> sb.append('\n')
              'r' -> sb.append('\r')
              't' -> sb.append('\t')
              'u' -> {
                if (i + 4 > s.length) fail("bad unicode escape")
                var code = 0
                for (k in 0 until 4) {
                  val digit = Character.digit(s[i + k], 16)
                  if (digit < 0) fail("bad unicode escape")
                  code = code * 16 + digit
                }
                i += 4
                sb.append(code.toChar())
              }
              else -> fail("bad escape")
            }
          }
          c < ' ' -> fail("control character in a string")
          else -> sb.append(c)
        }
      }
    }

    private fun num(): Double {
      val start = i
      if (s[i] == '-') i++
      if (atEnd()) fail("bad number")
      if (s[i] == '0') i++
      else if (s[i] in '1'..'9') while (!atEnd() && s[i] in '0'..'9') i++
      else fail("bad number")
      if (!atEnd() && s[i] == '.') {
        i++
        val digits = i
        while (!atEnd() && s[i] in '0'..'9') i++
        if (i == digits) fail("bad number")
      }
      if (!atEnd() && (s[i] == 'e' || s[i] == 'E')) {
        i++
        if (!atEnd() && (s[i] == '+' || s[i] == '-')) i++
        val digits = i
        while (!atEnd() && s[i] in '0'..'9') i++
        if (i == digits) fail("bad number")
      }
      val value = s.substring(start, i).toDouble()
      if (!value.isFinite()) fail("bad number")
      return value
    }
  }
}
