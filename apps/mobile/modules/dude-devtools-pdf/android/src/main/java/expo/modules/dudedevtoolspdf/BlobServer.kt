package expo.modules.dudedevtoolspdf

import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import java.io.File
import java.io.InputStream
import java.io.RandomAccessFile

/** Serves exactly one file at exactly one URL with the range in the query. It never serves `file:` or `content:`, and the file was checked to be inside the private files directory by the caller. */
class BlobServer(private val file: File) {
  /** A `RandomAccessFile`-backed stream of one byte range. */
  private class RangeStream(file: File, start: Long, private var left: Long) : InputStream() {
    private val raf = RandomAccessFile(file, "r").also { it.seek(start) }
    override fun read(): Int {
      if (left <= 0) return -1
      val b = raf.read()
      if (b >= 0) left--
      return b
    }
    override fun read(b: ByteArray, off: Int, len: Int): Int {
      if (left <= 0) return -1
      val n = raf.read(b, off, minOf(len.toLong(), left).toInt())
      if (n > 0) left -= n
      return n
    }
    // Chromium derives Content-Length from this when no header is given, so it is the range length (the page also knows the total from `open`).
    override fun available(): Int = minOf(left, Int.MAX_VALUE.toLong()).toInt()
    override fun close() = raf.close()
  }

  private val noStore = mapOf("Cache-Control" to "no-store")

  private fun empty(status: Int, reason: String, headers: Map<String, String> = noStore) = WebResourceResponse("text/plain", "utf-8", status, reason, headers, "".byteInputStream())

  /** An empty 403 for every other http or https request. Nothing is fetched. */
  fun refuse(): WebResourceResponse = empty(403, "Forbidden")

  fun matches(request: WebResourceRequest): Boolean = BlobUrl.matches(request.url.toString())

  fun serve(request: WebResourceRequest): WebResourceResponse {
    if (request.method != "GET") return refuse()
    val total = file.length()
    return when (val range = RangeParser.parse(request.url.encodedQuery, total)) {
      is ByteRange.Malformed -> empty(400, "Bad Request")
      is ByteRange.Unsatisfiable -> empty(416, "Range Not Satisfiable", noStore + mapOf("Content-Range" to "bytes */$total"))
      is ByteRange.Satisfiable -> {
        // The page runs at about:blank, so its fetch to the .invalid origin is cross-origin: CORS must allow it.
        val headers = noStore + mapOf(
          "Access-Control-Allow-Origin" to "*",
          "Access-Control-Expose-Headers" to "Content-Range, Content-Length",
          "Accept-Ranges" to "bytes",
          "Content-Range" to "bytes ${range.start}-${range.end}/${range.total}",
        )
        WebResourceResponse("application/pdf", null, 206, "Partial Content", headers, RangeStream(file, range.start, range.length))
      }
    }
  }
}
