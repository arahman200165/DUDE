package expo.modules.dudedevtoolspdf

/** The outcome of reading the range of one blob request. */
sealed class ByteRange {
  /** Bytes `start..end` (inclusive) of a file of `total` bytes. */
  data class Satisfiable(val start: Long, val end: Long, val total: Long) : ByteRange() {
    val length: Long get() = end - start + 1
  }

  /** A well-formed range the file cannot satisfy (416). */
  data object Unsatisfiable : ByteRange()

  /** A request that does not carry a usable range (400). */
  data object Malformed : ByteRange()
}

/**
 * Reads the range from the QUERY of the one blob URL: `doc.pdf?b=<begin>&e=<end inclusive>` (32-SS4, Milestone 979, PD-225). A custom `Range` header would make the page's fetch a CORS request with a
 * preflight for any start above zero, and Android never lets `shouldInterceptRequest` see a preflight, so the range travels in the query: a plain GET. Plain Kotlin so it is unit tested on the JVM.
 */
object RangeParser {
  /** The most one response carries; the page asks in 256 KiB chunks, so anything near this is not the page. */
  const val MAX_SPAN_BYTES = 16L * 1024 * 1024

  /** The value of `name` in a raw (still percent-encoded) query, or null. Only decimal digits are ever valid here, so no decoding is needed. */
  fun queryValue(rawQuery: String?, name: String): String? {
    if (rawQuery == null) return null
    for (pair in rawQuery.split('&')) {
      val eq = pair.indexOf('=')
      if (eq > 0 && pair.substring(0, eq) == name) return pair.substring(eq + 1)
    }
    return null
  }

  private fun digits(text: String?): Long? {
    if (text == null || text.isEmpty() || text.length > 15) return null
    for (c in text) if (c !in '0'..'9') return null
    return text.toLong()
  }

  fun parse(rawQuery: String?, total: Long): ByteRange {
    val begin = digits(queryValue(rawQuery, "b")) ?: return ByteRange.Malformed
    val endText = queryValue(rawQuery, "e")
    val requestedEnd = if (endText == null) total - 1 else digits(endText) ?: return ByteRange.Malformed
    if (total <= 0 || begin >= total || requestedEnd < begin) return ByteRange.Unsatisfiable
    val end = minOf(requestedEnd, total - 1)
    if (end - begin + 1 > MAX_SPAN_BYTES) return ByteRange.Malformed
    return ByteRange.Satisfiable(begin, end, total)
  }
}
