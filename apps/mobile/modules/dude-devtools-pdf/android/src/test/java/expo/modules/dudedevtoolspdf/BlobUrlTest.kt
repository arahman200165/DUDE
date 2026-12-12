package expo.modules.dudedevtoolspdf

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class BlobUrlTest {
  @Test fun theOriginIsTheOneTheBundleNames() {
    assertEquals("https://pdf-blob.invalid", BlobUrl.ORIGIN)
    assertEquals("https://pdf-blob.invalid/doc.pdf", BlobUrl.URL)
  }

  @Test fun matchesTheBlobWithAnyQueryOrFragment() {
    assertTrue(BlobUrl.matches("https://pdf-blob.invalid/doc.pdf"))
    assertTrue(BlobUrl.matches("https://pdf-blob.invalid/doc.pdf?b=0&e=9"))
    assertTrue(BlobUrl.matches("https://pdf-blob.invalid/doc.pdf#page=2"))
    assertTrue(BlobUrl.matches("https://pdf-blob.invalid/doc.pdf?b=0#x"))
  }

  @Test fun matchesNothingElse() {
    for (url in listOf(
      "http://pdf-blob.invalid/doc.pdf", "https://pdf-blob.invalid/other.pdf", "https://pdf-blob.invalid/doc.pdf/", "https://pdf-blob.invalid/doc.pdfx",
      "https://pdf-blob.invalid:8443/doc.pdf", "https://evil.example/doc.pdf", "https://pdf-blob.invalid.evil.example/doc.pdf", "https://pdf-blob.invalid@evil.example/doc.pdf",
      "https://evil.example/?https://pdf-blob.invalid/doc.pdf", "https://evil.example/#https://pdf-blob.invalid/doc.pdf", "file:///data/doc.pdf", "content://x/doc.pdf", "",
      "HTTPS://pdf-blob.invalid/doc.pdf",
    )) assertFalse("url: $url", BlobUrl.matches(url))
  }

  @Test fun everyHttpAndHttpsSchemeIsNetwork() {
    assertTrue(BlobUrl.isNetwork("http")); assertTrue(BlobUrl.isNetwork("https")); assertTrue(BlobUrl.isNetwork("HTTPS")); assertTrue(BlobUrl.isNetwork("Http"))
    for (scheme in listOf("data", "blob", "about", "file", "content", "ws", "wss", "ftp", "", null)) assertFalse("scheme: $scheme", BlobUrl.isNetwork(scheme))
  }
}
