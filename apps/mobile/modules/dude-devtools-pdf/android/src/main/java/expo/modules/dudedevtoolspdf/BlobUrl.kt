package expo.modules.dudedevtoolspdf

/** The one address the page may read (32-SS4, Milestone 979, PD-225). The `.invalid` TLD never resolves, so even a request that escaped the interceptor could not reach a host. */
object BlobUrl {
  const val ORIGIN = "https://pdf-blob.invalid"
  const val URL = "$ORIGIN/doc.pdf"

  /** True only for exactly `URL`, whatever its query or fragment. */
  fun matches(url: String): Boolean {
    var cut = url.length
    val query = url.indexOf('?')
    val fragment = url.indexOf('#')
    if (query >= 0) cut = minOf(cut, query)
    if (fragment >= 0) cut = minOf(cut, fragment)
    return url.substring(0, cut) == URL
  }

  /** The requests that must never reach the network: any http or https address (case-insensitive scheme). */
  fun isNetwork(scheme: String?): Boolean = scheme != null && (scheme.equals("http", true) || scheme.equals("https", true))
}
