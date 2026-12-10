package expo.modules.dudedevtoolssavespherecapture

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.security.SecureRandom

/** The pure rules of the queue format; `safeName` must agree with `safeFileName` in `format.ts` (the intake and the capture screen name staged files the same way). */
class CaptureFormatTest {
  @Test fun safeNameMatchesTheJavaScriptRules() {
    assertEquals("report.pdf", CaptureFormat.safeName("report.pdf"))
    assertEquals("_.._etc_passwd", CaptureFormat.safeName("../../etc/passwd"))
    assertEquals("_.._etc_passwd", CaptureFormat.safeName("/../etc/passwd"))
    assertEquals("a_b_c_d_e_f_g_h_i_j", CaptureFormat.safeName("a\\b/c:d*e?f\"g<h>i|j"))
    assertEquals("a_b", CaptureFormat.safeName("a\u0000b"))
    assertEquals("hidden", CaptureFormat.safeName("...  hidden"))
    assertEquals("shared-file", CaptureFormat.safeName(""))
    assertEquals("shared-file", CaptureFormat.safeName("....   "))
    assertEquals(120, CaptureFormat.safeName("x".repeat(500)).length)
  }

  @Test fun safeNameNeverCutsASurrogatePairInHalf() {
    val name = "x".repeat(119) + "😀" + "tail"
    val cut = CaptureFormat.safeName(name)
    assertEquals(119, cut.length)
    assertFalse(cut.last().isHighSurrogate())
  }

  @Test fun stagedPathsAreIndexedAndInsideFiles() {
    assertEquals("files/000-a.txt", CaptureFormat.stagedRelPath(0, "a.txt"))
    assertEquals("files/049-b", CaptureFormat.stagedRelPath(49, "b"))
    assertEquals("files/003-shared-file", CaptureFormat.stagedRelPath(3, ""))
    assertFalse(CaptureFormat.stagedRelPath(1, "../x").contains("/../"))
  }

  @Test fun keysAreUuidV7AndCarryTheirTime() {
    val random = SecureRandom()
    val now = 1_800_000_123_456L
    val key = CaptureFormat.newKey(now, random)
    assertTrue(CaptureFormat.isKey(key))
    assertEquals(now, CaptureFormat.keyTime(key))
    assertTrue(CaptureFormat.newKey(now + 1, random) > key.substring(0, 8))
    assertEquals(36, key.length)
    assertFalse(CaptureFormat.isKey(key.uppercase()))
    assertFalse(CaptureFormat.isKey("0198a1b2-c3d4-4e5f-8a6b-7c8d9e0f1a2b"))
    assertFalse(CaptureFormat.isKey(null))
    assertNull(CaptureFormat.keyTime("nope"))
  }

  @Test fun mimeTypesAreAlwaysOnesTheParserAccepts() {
    assertEquals("image/png", CaptureFormat.normalizeMime("image/png"))
    assertEquals("text/plain", CaptureFormat.normalizeMime("text/plain; charset=utf-8"))
    assertEquals("application/octet-stream", CaptureFormat.normalizeMime("*/*"))
    assertEquals("application/octet-stream", CaptureFormat.normalizeMime(null))
    assertEquals("application/octet-stream", CaptureFormat.normalizeMime("garbage"))
    assertEquals("application/octet-stream", CaptureFormat.normalizeMime("a/" + "b".repeat(300)))
    assertEquals("text/*", CaptureFormat.normalizeMime("text/*"))
  }

  @Test fun onlyAWholeHttpUrlIsALink() {
    assertEquals("https://a.example/x", CaptureFormat.urlOf(" https://a.example/x\n"))
    assertEquals("HTTP://A.EXAMPLE", CaptureFormat.urlOf("HTTP://A.EXAMPLE"))
    assertNull(CaptureFormat.urlOf("see https://a.example"))
    assertNull(CaptureFormat.urlOf("https://a.example and more"))
    assertNull(CaptureFormat.urlOf("ftp://a.example"))
    assertNull(CaptureFormat.urlOf("https://" + "a".repeat(CaptureFormat.URL_MAX)))
  }

  @Test fun theLimitsEqualTheOnesTheParserEnforces() {
    // format.ts and @dude-devtools/savesphere/limits: 50 files, 300-character title, 512-character name, 8192-character URL, 256 KiB * 4 characters of text.
    assertEquals(50, CaptureFormat.FILES_MAX)
    assertEquals(300, CaptureFormat.TITLE_MAX)
    assertEquals(512, CaptureFormat.DISPLAY_NAME_MAX)
    assertEquals(8192, CaptureFormat.URL_MAX)
    assertEquals(1_048_576, CaptureFormat.TEXT_ENVELOPE_MAX_CHARS)
    assertEquals(120, CaptureFormat.FILE_NAME_MAX)
    assertEquals("savesphere-capture", CaptureFormat.DIRECTORY)
  }

  @Test fun theFormatSourceAgreesWithTheKotlinLimits() {
    // Reads the specification when the test runs from the repository (the Gradle project is two levels inside apps/mobile).
    val format = generateSequence(File("").absoluteFile) { it.parentFile }.map { File(it, "apps/mobile/src/savesphere/capture/format.ts") }.firstOrNull { it.isFile } ?: return
    val text = format.readText()
    assertTrue(text.contains("CAPTURE_DIRECTORY = 'savesphere-capture'"))
    assertTrue(text.contains("CAPTURE_PARTIAL_FILE = '.partial'"))
    assertTrue(text.contains("CAPTURE_ENVELOPE_FILE = 'envelope.json'"))
    assertTrue(text.contains("CAPTURE_FILE_NAME_MAX = 120"))
    assertTrue(text.contains("raw.title ?? raw.subject }, 'title', 300)"))
    assertTrue(text.contains("name.length > 512"))
    assertTrue(text.contains("CAPTURE_TEXT_MAX_BYTES * 4"))
  }
}
