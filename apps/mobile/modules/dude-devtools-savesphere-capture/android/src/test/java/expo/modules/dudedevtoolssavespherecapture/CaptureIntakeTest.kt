package expo.modules.dudedevtoolssavespherecapture

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.ByteArrayInputStream
import java.io.File
import java.io.IOException
import java.io.InputStream
import java.security.MessageDigest
import java.security.SecureRandom
import java.time.Instant

/** The share intake against the queue format `apps/mobile/src/savesphere/capture/format.ts` specifies (32-SS3, Milestone 902): plain JVM, no Android class. */
class CaptureIntakeTest {
  @get:Rule val folder = TemporaryFolder()

  private fun root() = File(folder.root, "savesphere-capture").also { it.mkdirs() }
  private fun intake(free: (File) -> Long = { Long.MAX_VALUE }, now: Long = 1_800_000_000_000L) = CaptureIntake(root(), { now }, SecureRandom(), free)

  private class MemorySource(override val name: String?, override val mime: String?, private val bytes: ByteArray, override val declaredSize: Long = bytes.size.toLong()) : IntakeSource {
    override fun open(): InputStream = ByteArrayInputStream(bytes)
  }
  private class BrokenSource(override val name: String?, private val how: () -> InputStream?) : IntakeSource {
    override val mime: String? = "application/pdf"
    override val declaredSize: Long = -1
    override fun open(): InputStream? = how()
  }

  private fun envelopeOf(dir: File) = JSONObject(File(dir, CaptureFormat.ENVELOPE).readText())
  private fun sha256(bytes: ByteArray) = MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") { "%02x".format(it) }
  private fun captureDir(result: IntakeResult) = File(root(), result.key!!)

  // The same patterns `parseEnvelope` uses; an envelope this intake writes must satisfy every one.
  private val stagedPath = Regex("^files/[0-9]{3}-[^/\\\\\\u0000-\\u001f]{1,200}$")
  private val mimePattern = Regex("^[\\w.+-]+/[\\w.+*-]+(;.*)?$")

  @Test fun aTextShareIsACompleteCaptureInTheFormat() {
    val result = intake().ingest(IntakeRequest("hello from another app", "A subject", emptyList()))
    val dir = captureDir(result)
    assertTrue(CaptureFormat.isKey(result.key))
    assertTrue(File(dir, CaptureFormat.ENVELOPE).isFile)
    assertFalse("the marker is gone when the capture is complete", File(dir, CaptureFormat.PARTIAL).exists())
    assertEquals(setOf(CaptureFormat.ENVELOPE, CaptureFormat.FILES), dir.list()!!.toSet())
    val envelope = envelopeOf(dir)
    assertEquals(1, envelope.getInt("version"))
    assertEquals(result.key, envelope.getString("idempotencyKey"))
    assertEquals("share-android", envelope.getString("channel"))
    assertEquals("hello from another app", envelope.getString("text"))
    assertEquals("A subject", envelope.getString("title"))
    assertFalse(envelope.has("url"))
    assertEquals(0, envelope.getJSONArray("files").length())
    assertFalse(envelope.has("failures"))
    assertEquals(1_800_000_000_000L, Instant.parse(envelope.getString("clientAt")).toEpochMilli())
    assertEquals(CaptureFormat.keyTime(result.key!!), 1_800_000_000_000L)
  }

  @Test fun aLinkShareKeepsTheUrlAndNotTheSameCharactersAsText() {
    val result = intake().ingest(IntakeRequest("  https://example.com/a?b=c#d  ", "Example", emptyList()))
    val envelope = envelopeOf(captureDir(result))
    assertEquals("https://example.com/a?b=c#d", envelope.getString("url"))
    assertFalse(envelope.has("text"))
    // A sentence that merely contains a link stays text.
    val sentence = envelopeOf(captureDir(intake().ingest(IntakeRequest("read https://example.com now", null, emptyList()))))
    assertEquals("read https://example.com now", sentence.getString("text"))
    assertFalse(sentence.has("url"))
  }

  @Test fun filesAreStagedWithTheirHashAndSizeAndNamedByIndex() {
    val a = ByteArray(1000) { (it % 251).toByte() }
    val b = "second".toByteArray()
    val result = intake().ingest(IntakeRequest(null, null, listOf(MemorySource("report.pdf", "application/pdf", a), MemorySource("../../etc/passwd", "text/plain; charset=utf-8", b)), "text/plain"))
    val dir = captureDir(result)
    assertEquals(2, result.files)
    assertEquals(1006L, result.bytes)
    val files = envelopeOf(dir).getJSONArray("files")
    val first = files.getJSONObject(0)
    assertEquals("files/000-report.pdf", first.getString("relPath"))
    assertEquals(sha256(a), first.getString("sha256"))
    assertEquals(1000, first.getInt("size"))
    assertEquals("application/pdf", first.getString("mime"))
    assertArrayEqualsOnDisk(File(dir, "files/000-report.pdf"), a)
    val second = files.getJSONObject(1)
    assertEquals("files/001-_.._etc_passwd", second.getString("relPath"))
    assertEquals("text/plain", second.getString("mime"))
    assertEquals(sha256(b), second.getString("sha256"))
    for (i in 0 until files.length()) {
      val entry = files.getJSONObject(i)
      assertTrue(stagedPath.matches(entry.getString("relPath")))
      assertTrue(mimePattern.matches(entry.getString("mime")))
      assertTrue(Regex("^[0-9a-f]{64}$").matches(entry.getString("sha256")))
      assertTrue(entry.getString("name").length <= 512)
      assertTrue(File(dir, entry.getString("relPath")).isFile)
    }
  }

  private fun assertArrayEqualsOnDisk(file: File, expected: ByteArray) = assertTrue(file.readBytes().contentEquals(expected))

  @Test fun theMarkerIsWrittenFirstAndNoEnvelopeExistsWhileTheCopyRuns() {
    val seen = ArrayList<String>()
    val spy = object : IntakeSource {
      override val name = "big.bin"
      override val mime = "application/octet-stream"
      override val declaredSize = -1L
      override fun open(): InputStream = object : InputStream() {
        var left = 200_000
        override fun read(): Int = if (left-- > 0) 7 else -1
        override fun read(b: ByteArray, off: Int, len: Int): Int {
          if (seen.isEmpty()) {
            val dir = root().listFiles()!!.single()
            seen.add("partial=" + File(dir, CaptureFormat.PARTIAL).exists())
            seen.add("envelope=" + File(dir, CaptureFormat.ENVELOPE).exists())
          }
          if (left <= 0) return -1
          val n = minOf(len, left)
          java.util.Arrays.fill(b, off, off + n, 7)
          left -= n
          return n
        }
      }
    }
    val result = intake().ingest(IntakeRequest(null, null, listOf(spy)))
    assertEquals(listOf("partial=true", "envelope=false"), seen)
    assertTrue(File(captureDir(result), CaptureFormat.ENVELOPE).isFile)
    assertFalse(File(captureDir(result), CaptureFormat.PARTIAL).exists())
  }

  @Test fun aKilledCopyLeavesOnlyAnIncompleteDirectory() {
    // A process kill cannot be staged in one JVM; an Error thrown from the stream is the closest stand-in, and the directory is then removed. What a real kill leaves is the
    // state asserted in the previous test: the marker and no envelope, which scan() never counts as complete.
    val dir = File(root(), CaptureFormat.newKey(1_800_000_000_000L, SecureRandom()))
    File(dir, "files").mkdirs()
    File(dir, CaptureFormat.PARTIAL).writeText("")
    File(dir, "files/000-a.bin").writeBytes(ByteArray(10))
    assertFalse(File(dir, CaptureFormat.ENVELOPE).exists())
    assertTrue(File(dir, CaptureFormat.PARTIAL).exists())
    val failing = BrokenSource("a.pdf") { object : InputStream() { override fun read() = throw OutOfMemoryError() } }
    val before = root().list()!!.toSet()
    try { intake().ingest(IntakeRequest(null, null, listOf(failing))) } catch (_: Throwable) { /* the intake reports a failure */ }
    assertEquals("the failed intake removed its own directory and left the older one alone", before, root().list()!!.toSet())
  }

  @Test fun aFileThatCannotBeReadIsRecordedAndTheRestIsKept() {
    val denied = BrokenSource("secret.pdf") { throw SecurityException("no grant for /private/path") }
    val missing = BrokenSource("gone.pdf") { null }
    val broken = BrokenSource("io.pdf") { object : InputStream() { override fun read(): Int = throw IOException("disk") } }
    val good = MemorySource("good.txt", "text/plain", "ok".toByteArray())
    val result = intake().ingest(IntakeRequest(null, null, listOf(denied, missing, broken, good)))
    val dir = captureDir(result)
    assertEquals(1, result.files)
    assertEquals(3, result.failures)
    val envelope = envelopeOf(dir)
    assertEquals(1, envelope.getJSONArray("files").length())
    val failures = envelope.getJSONArray("failures")
    assertEquals(listOf("unreadable", "io-error", "io-error"), (0 until failures.length()).map { failures.getJSONObject(it).getString("reason") })
    assertEquals("secret.pdf", failures.getJSONObject(0).getString("name"))
    // No error text or path reaches the envelope, and the half-written targets are gone.
    assertFalse(envelope.toString().contains("/private/path"))
    assertEquals(listOf("003-good.txt"), File(dir, "files").list()!!.toList())
  }

  @Test fun aShareWithNothingKeptLeavesNoDirectory() {
    val result = intake().ingest(IntakeRequest(null, null, listOf(BrokenSource("a.pdf") { null })))
    assertNull(result.key)
    assertEquals(listOf("io-error"), result.failureReasons)
    assertEquals(0, root().list()!!.size)
    assertNull(intake().ingest(IntakeRequest("   ", "  ", emptyList())).key)
    assertEquals(0, root().list()!!.size)
  }

  @Test fun moreThanTheFileLimitKeepsTheFirstFiftyAndSaysSo() {
    val sources = (0 until 53).map { MemorySource("f$it.txt", "text/plain", byteArrayOf(it.toByte())) }
    val result = intake().ingest(IntakeRequest(null, null, sources))
    assertEquals(CaptureFormat.FILES_MAX, result.files)
    val envelope = envelopeOf(captureDir(result))
    assertEquals(50, envelope.getJSONArray("files").length())
    assertEquals("too-many-files", envelope.getJSONArray("failures").getJSONObject(0).getString("reason"))
    assertEquals(setOf("000-f0.txt", "049-f49.txt"), File(captureDir(result), "files").list()!!.filter { it.startsWith("000") || it.startsWith("049") }.toSet())
  }

  @Test fun aLargeFileStreamsThroughAFixedBufferWithTheRightHash() {
    val size = 40L * 1024 * 1024 + 123
    val digest = MessageDigest.getInstance("SHA-256")
    var produced = 0L
    val stream = object : InputStream() {
      private var position = 0L
      override fun read(): Int = throw UnsupportedOperationException("single bytes are never read")
      override fun read(b: ByteArray, off: Int, len: Int): Int {
        if (len > 64 * 1024) throw AssertionError("the intake asked for more than its 64 KiB buffer")
        if (position >= size) return -1
        val n = minOf(len.toLong(), size - position).toInt()
        for (i in 0 until n) b[off + i] = ((position + i) % 253).toByte()
        digest.update(b, off, n)
        position += n
        produced = position
        return n
      }
    }
    val source = object : IntakeSource {
      override val name = "large.bin"; override val mime = "application/octet-stream"; override val declaredSize = size
      override fun open(): InputStream = stream
    }
    val result = intake().ingest(IntakeRequest(null, null, listOf(source)))
    val entry = envelopeOf(captureDir(result)).getJSONArray("files").getJSONObject(0)
    assertEquals(size, entry.getLong("size"))
    assertEquals(size, produced)
    assertEquals(digest.digest().joinToString("") { "%02x".format(it) }, entry.getString("sha256"))
    assertEquals(size, File(captureDir(result), "files/000-large.bin").length())
  }

  @Test fun aFileBiggerThanTheFreeSpaceIsRefusedBeforeItIsCopied() {
    var opened = false
    val big = object : IntakeSource {
      override val name = "movie.mp4"; override val mime = "video/mp4"; override val declaredSize = 500L * 1024 * 1024
      override fun open(): InputStream? { opened = true; return null }
    }
    val result = intake(free = { 100L * 1024 * 1024 }).ingest(IntakeRequest("keep this note", null, listOf(big)))
    assertFalse(opened)
    val envelope = envelopeOf(captureDir(result))
    assertEquals("keep this note", envelope.getString("text"))
    assertEquals("not-enough-space", envelope.getJSONArray("failures").getJSONObject(0).getString("reason"))
  }

  @Test fun textHasNoHubCapButTheEnvelopeBoundIsKept() {
    // Between the Hub's 256 KiB and the parser's bound the text is stored whole (the app's reconcile fails it as too large).
    val long = "a".repeat(300 * 1024)
    val kept = envelopeOf(captureDir(intake().ingest(IntakeRequest(long, null, emptyList()))))
    assertEquals(long, kept.getString("text"))
    // Beyond what the parser can read it is not written (and a share of only that text keeps nothing).
    val result = intake().ingest(IntakeRequest("b".repeat(CaptureFormat.TEXT_ENVELOPE_MAX_CHARS + 1), null, listOf(MemorySource("n.txt", "text/plain", byteArrayOf(1)))))
    val envelope = envelopeOf(captureDir(result))
    assertFalse(envelope.has("text"))
    assertEquals("text-too-large", envelope.getJSONArray("failures").getJSONObject(0).getString("reason"))
    assertNull(intake().ingest(IntakeRequest("c".repeat(CaptureFormat.TEXT_ENVELOPE_MAX_CHARS + 1), null, emptyList())).key)
  }

  @Test fun fieldsAreCutToWhatTheParserAccepts() {
    val longName = "n".repeat(900) + ".pdf"
    val result = intake().ingest(IntakeRequest(null, "t".repeat(500), listOf(MemorySource(longName, "*/*", byteArrayOf(1)), MemorySource("x", "not a mime", byteArrayOf(1)), MemorySource(null, null, byteArrayOf(1)))))
    val envelope = envelopeOf(captureDir(result))
    assertEquals(300, envelope.getString("title").length)
    val files = envelope.getJSONArray("files")
    assertEquals(512, files.getJSONObject(0).getString("name").length)
    assertEquals("application/octet-stream", files.getJSONObject(0).getString("mime"))
    assertEquals("application/octet-stream", files.getJSONObject(1).getString("mime"))
    assertEquals("shared-file", files.getJSONObject(2).getString("name"))
    assertEquals("files/002-shared-file", files.getJSONObject(2).getString("relPath"))
    for (i in 0 until files.length()) assertTrue(stagedPath.matches(files.getJSONObject(i).getString("relPath")))
  }

  @Test fun theQueueStillAcceptsAnotherShareAndEveryCaptureHasItsOwnKey() {
    val a = intake().ingest(IntakeRequest("one", null, emptyList()))
    val b = intake().ingest(IntakeRequest("two", null, emptyList()))
    assertTrue(a.key != b.key)
    assertEquals(setOf(a.key, b.key), root().list()!!.toSet())
  }
}
