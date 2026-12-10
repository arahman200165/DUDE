package expo.modules.dudedevtoolshub

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File
import java.io.IOException
import java.nio.file.Files

/**
 * The file queue as the Kotlin worker reads and writes it (32-SS3, Milestone 903, PD-186). The documents below are written the way `format.ts` and the Kotlin share intake write them (the
 * intake's `org.json` escapes slashes), so a change to either side that the worker cannot read fails here. Plain JVM.
 */
class CaptureQueueTest {
  @get:Rule val folder = TemporaryFolder()
  private val key = "0198a1b2-c3d4-7e5f-8a6b-7c8d9e0f1a2b"
  private val sha = "a".repeat(64)

  private fun queue() = CaptureQueue(File(folder.root, "savesphere-capture").apply { mkdirs() })
  private fun dirOf(queue: CaptureQueue, k: String = key) = File(queue.root, k).apply { mkdirs() }

  /** `envelope.json` exactly as `serializeEnvelope` writes it (JSON.stringify). */
  private fun envelopeJson(files: String = "[{\"name\":\"a.txt\",\"mime\":\"text/plain\",\"size\":5,\"sha256\":\"$sha\",\"relPath\":\"files/000-a.txt\"}]", extra: String = "") =
    "{\"version\":1,\"idempotencyKey\":\"$key\",\"channel\":\"quick\",\"clientAt\":\"2026-12-08T10:00:00.000Z\",\"text\":\"hello\",\"files\":$files$extra}"

  private fun write(queue: CaptureQueue, name: String, text: String, k: String = key) { File(dirOf(queue, k), name).writeText(text) }

  private fun complete(queue: CaptureQueue, envelope: String = envelopeJson()): QueuedCapture {
    write(queue, "envelope.json", envelope)
    File(dirOf(queue), "files").mkdirs()
    File(dirOf(queue), "files/000-a.txt").writeText("hello")
    return queue.load(key)!!
  }

  @Test fun readsAnEnvelopeAsTheJavaScriptSideWritesIt() {
    val queue = queue()
    val capture = complete(queue, envelopeJson(extra = ",\"title\":\"A title\",\"url\":\"https://example.com/a\",\"remark\":\"mine\""))
    val envelope = capture.envelope
    assertEquals(key, envelope.key)
    assertEquals("quick", envelope.channel)
    assertEquals("2026-12-08T10:00:00.000Z", envelope.clientAt)
    assertEquals("A title", envelope.title)
    assertEquals("hello", envelope.text)
    assertEquals("https://example.com/a", envelope.url)
    assertEquals("mine", envelope.remark)
    assertEquals(1, envelope.files.size)
    assertEquals("files/000-a.txt", envelope.files[0].relPath)
    assertEquals(sha, envelope.files[0].sha256)
    assertEquals(QueueStatus.NEW, capture.status)
    assertFalse(capture.failed)
  }

  @Test fun readsTheKotlinIntakesEnvelopeWithEscapedSlashesAndTheSpikesOlderSpellings() {
    val queue = queue()
    // org.json writes `\/`; the spike wrote `key`, `createdAt` and `subject`; a file with no hash has `"sha256":null`.
    val text = "{\"version\":1,\"key\":\"$key\",\"channel\":\"share-android\",\"createdAt\":\"2026-12-08T10:00:00Z\",\"subject\":\"S\",\"url\":\"https:\\/\\/example.com\\/x\",\"files\":[{\"name\":\"a.txt\",\"mime\":\"application\\/octet-stream\",\"size\":5,\"sha256\":null,\"relPath\":\"files\\/000-a.txt\"}]}"
    val capture = complete(queue, text)
    assertEquals("S", capture.envelope.title)
    assertEquals("https://example.com/x", capture.envelope.url)
    assertEquals("share-android", capture.envelope.channel)
    assertNull(capture.envelope.files[0].sha256)
    assertEquals("files/000-a.txt", capture.envelope.files[0].relPath)
  }

  @Test fun refusesAnEnvelopeThatIsNotWholeAndValid() {
    val bad = listOf(
      envelopeJson().replace("\"version\":1", "\"version\":2"),
      envelopeJson().replace("\"channel\":\"quick\"", "\"channel\":\"mail-forward\""),
      envelopeJson().replace(key, "0198a1b2-c3d4-7e5f-8a6b-000000000000"),
      envelopeJson().replace("2026-12-08T10:00:00.000Z", "yesterday"),
      envelopeJson(files = "[{\"name\":\"a\",\"mime\":\"text/plain\",\"size\":5,\"sha256\":null,\"relPath\":\"../x\"}]"),
      envelopeJson(files = "[{\"name\":\"a\",\"mime\":\"text/plain\",\"size\":5,\"sha256\":\"zz\",\"relPath\":\"files/000-a\"}]"),
      envelopeJson(files = "[{\"name\":\"a\",\"mime\":\"nope\",\"size\":5,\"sha256\":null,\"relPath\":\"files/000-a\"},{\"name\":\"a\",\"mime\":\"text/plain\",\"size\":5,\"sha256\":null,\"relPath\":\"files/000-a\"}]"),
      envelopeJson(files = "[{\"name\":\"a\",\"mime\":\"text/plain\",\"size\":5,\"sha256\":null,\"relPath\":\"files/000-a\"},{\"name\":\"a\",\"mime\":\"text/plain\",\"size\":5,\"sha256\":null,\"relPath\":\"files/000-a\"}]"),
      "not json",
    )
    for (text in bad) assertThrows(Exception::class.java) { CaptureQueue.parseEnvelope(text, key) }
  }

  @Test fun aCaptureIsCompleteOnlyWithAnEnvelopeAndNoPartialMarker() {
    val queue = queue()
    complete(queue)
    val other = "0198a1b2-c3d4-7e5f-8a6b-111111111111"
    write(queue, "envelope.json", envelopeJson().replace(key, other), other)
    write(queue, ".partial", "", other)
    val third = "0198a1b2-c3d4-7e5f-8a6b-222222222222"
    write(queue, "state.json", "{}", third)
    File(queue.root, "not-a-key").mkdirs()
    assertEquals(listOf(key), queue.scan().map { it.key })
    assertNull(queue.load(other))
    assertNull(queue.load(third))
    assertNull(queue.load("../escape"))
  }

  @Test fun theStatusRoundTripsThroughTheDocumentTheJavaScriptSideReads() {
    val queue = queue()
    complete(queue)
    queue.setStatus(key, QueueStatus("pending-upload", 2, 1_800_000_000_000L, null))
    val text = File(dirOf(queue), "state.json").readText()
    val json = JSONObject(text)
    assertEquals(1, json.getInt("version"))
    assertEquals("pending-upload", json.getString("state"))
    assertEquals(2, json.getInt("attempts"))
    assertEquals(1_800_000_000_000L, json.getLong("nextAttemptAt"))
    assertTrue(json.isNull("failure"))
    assertEquals(QueueStatus("pending-upload", 2, 1_800_000_000_000L, null), queue.load(key)!!.status)
    // What `serializeQueueStatus` writes for a fresh status.
    write(queue, "state.json", "{\"version\":1,\"state\":\"locally-saved\",\"attempts\":0,\"nextAttemptAt\":null,\"failure\":null}")
    assertEquals(QueueStatus.NEW, queue.load(key)!!.status)
    // A damaged state.json is a new capture, never a crash.
    write(queue, "state.json", "{garbage")
    assertEquals(QueueStatus.NEW, queue.load(key)!!.status)
    write(queue, "state.json", "{\"version\":1,\"state\":\"sent\",\"attempts\":0}")
    assertEquals(QueueStatus.NEW, queue.load(key)!!.status)
  }

  @Test fun theUploadStateKeepsEachFilesSessionAndSurvivesAWorkerAndAJavaScriptWriter() {
    val queue = queue()
    complete(queue)
    queue.recordUpload(key, "files/000-a.txt", UploadRecord("up_1", false, null))
    assertEquals(mapOf("files/000-a.txt" to UploadRecord("up_1", false, null)), queue.load(key)!!.uploads)
    queue.recordUpload(key, "files/000-a.txt", UploadRecord("up_1", true, "upload:up_1"))
    assertEquals(UploadRecord("up_1", true, "upload:up_1"), queue.load(key)!!.uploads["files/000-a.txt"])
    // What the JavaScript `serializeUploadState` writes.
    write(queue, "upload-state.json", "{\"version\":1,\"uploads\":{\"files/000-a.txt\":{\"uploadId\":\"up_2\",\"done\":false}}}")
    assertEquals(UploadRecord("up_2", false, null), queue.load(key)!!.uploads["files/000-a.txt"])
    queue.dropUpload(key, "files/000-a.txt")
    assertTrue(queue.load(key)!!.uploads.isEmpty())
    // The spike wrote no version.
    write(queue, "upload-state.json", "{\"uploads\":{\"files/000-a.txt\":{\"uploadId\":\"up_3\",\"done\":true,\"blobRef\":\"upload:up_3\"}}}")
    assertTrue(queue.load(key)!!.uploads["files/000-a.txt"]!!.done)
    // A record that is not a valid session is dropped with the whole document (the file is then uploaded again): never a bad session id sent to the Hub.
    write(queue, "upload-state.json", "{\"uploads\":{\"files/000-a.txt\":{\"uploadId\":\"../x\",\"done\":true}}}")
    assertTrue(queue.load(key)!!.uploads.isEmpty())
  }

  @Test fun aFailedMarkerWinsOverTheState() {
    val queue = queue()
    complete(queue)
    queue.markFailed(key, "refused", "refused", 422, 1234L, CaptureQueueMachine.refused(QueueStatus("pending-upload", 1, null, null), "refused"))
    val failed = JSONObject(File(dirOf(queue), "failed.json").readText())
    assertEquals("refused", failed.getString("failure"))
    assertEquals(422, failed.getInt("status"))
    assertEquals(1234L, failed.getLong("at"))
    val capture = queue.load(key)!!
    assertTrue(capture.failed)
    assertEquals("failed", capture.status.state)
    assertEquals("refused", capture.status.failure)
    // A marker the worker of the spike wrote (`status` and `at`, no `failure`).
    write(queue, "failed.json", "{\"status\":413,\"at\":1}")
    assertEquals("too-large", queue.load(key)!!.status.failure)
    write(queue, "state.json", "{\"version\":1,\"state\":\"pending-upload\",\"attempts\":0,\"nextAttemptAt\":null,\"failure\":null}")
    assertEquals("failed", queue.load(key)!!.status.state)
  }

  @Test fun everyWriteIsAtomicAndNeverRecreatesADiscardedCapture() {
    val queue = queue()
    complete(queue)
    queue.setStatus(key, QueueStatus("pending-upload", 1, null, null))
    assertFalse(File(dirOf(queue), "state.json.tmp").exists())
    queue.remove(key)
    assertFalse(File(queue.root, key).exists())
    assertThrows(IOException::class.java) { queue.setStatus(key, QueueStatus.NEW) }
    assertThrows(IOException::class.java) { queue.recordUpload(key, "files/000-a.txt", UploadRecord("x", false, null)) }
    assertFalse(File(queue.root, key).exists())
  }

  @Test fun aStagedFileMustBeARegularFileOfTheCapturedSizeInsideTheCaptureDirectory() {
    val queue = queue()
    val capture = complete(queue)
    val file = capture.envelope.files[0]
    assertEquals("hello", queue.stagedFile(capture, file).readText())
    File(dirOf(queue), "files/000-a.txt").writeText("hello!")
    assertThrows(StagedFileMissingException::class.java) { queue.stagedFile(capture, file) }
    File(dirOf(queue), "files/000-a.txt").delete()
    assertThrows(StagedFileMissingException::class.java) { queue.stagedFile(capture, file) }
    // A link that leaves the directory is refused (where the platform lets a test create one).
    val outside = File(folder.root, "outside.txt").apply { writeText("hello") }
    try { Files.createSymbolicLink(File(dirOf(queue), "files/000-a.txt").toPath(), outside.toPath()) } catch (_: Exception) { return }
    assertThrows(StagedFileMissingException::class.java) { queue.stagedFile(capture, file) }
  }

  @Test fun scanListsCapturesOldestFirstAndSkipsWhatItCannotRead() {
    val queue = queue()
    val older = "0198a1b2-0000-7e5f-8a6b-111111111111"
    val newer = "0198a1b2-ffff-7e5f-8a6b-111111111111"
    for (k in listOf(newer, older)) write(queue, "envelope.json", envelopeJson().replace(key, k), k)
    write(queue, "envelope.json", "garbage", "0198a1b2-aaaa-7e5f-8a6b-111111111111")
    assertEquals(listOf(older, newer), queue.scan().map { it.key })
    assertNotNull(queue.load(older))
  }
}
