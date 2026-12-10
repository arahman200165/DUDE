package expo.modules.dudedevtoolshub

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File
import java.io.IOException

/** A Hub that keeps what it is sent, with a hook before every call so a test can fail, stop or interfere at an exact point. */
private class FakeHub(private val chunkSize: Long = 4) : CaptureHubPort {
  class Session(val id: String, val size: Long, val chunkSize: Long, var state: String = "open") {
    val chunks = HashMap<Int, ByteArray>()
    val count get() = ((size + chunkSize - 1) / chunkSize).toInt()
  }
  val sessions = HashMap<String, Session>()
  val calls = ArrayList<String>()
  val posted = ArrayList<JSONObject>()
  val items = HashMap<String, Int>()
  var hook: (String) -> Unit = {}
  private var next = 1

  private fun session(id: String) = sessions[id] ?: throw HubStatusException(404, "not-found", "not-found")
  private fun info(s: Session) = UploadSessionInfo(s.id, s.state, s.size, s.chunkSize, s.count, rangesOf(s), if (s.state == "complete") "upload:${s.id}" else null)
  private fun rangesOf(s: Session): List<IntRange> = s.chunks.keys.sorted().map { it..it }

  override fun createUpload(size: Long, sha256: String?, mime: String, name: String): UploadSessionInfo {
    calls += "create"; hook("create")
    val s = Session("up${next++}", size, chunkSize)
    sessions[s.id] = s
    return info(s)
  }
  override fun uploadStatus(uploadId: String): UploadSessionInfo { calls += "status:$uploadId"; hook("status"); return info(session(uploadId)) }
  override fun putChunk(uploadId: String, index: Int, file: File, offset: Long, length: Long) {
    calls += "chunk:$uploadId:$index"; hook("chunk:$index")
    val s = session(uploadId)
    val bytes = file.readBytes().copyOfRange(offset.toInt(), (offset + length).toInt())
    s.chunks[index] = bytes
  }
  override fun completeUpload(uploadId: String): String {
    calls += "complete:$uploadId"; hook("complete")
    val s = session(uploadId)
    if (s.chunks.size != s.count) throw HubStatusException(409, "conflict", null)
    s.state = "complete"
    return "upload:${s.id}"
  }
  override fun postCapture(body: JSONObject): CaptureReceipt {
    calls += "post"; hook("post")
    val key = body.getString("idempotencyKey")
    posted += body
    val first = key !in items
    if (first) items[key] = items.size + 1
    hook("posted")
    return CaptureReceipt(if (first) 201 else 200, !first)
  }
  fun uploadedBytes(id: String): ByteArray = session(id).chunks.toSortedMap().values.fold(ByteArray(0)) { a, b -> a + b }
}

/** The upload loop, adversarially (32-SS3, Milestone 903, PD-184, PD-186): resume, replay, refusal, backoff, stop and interference, all against a fake Hub and a real queue directory. */
class CaptureUploadEngineTest {
  @get:Rule val folder = TemporaryFolder()
  private val sha = "b".repeat(64)
  private val keys = listOf("0198a1b2-0001-7e5f-8a6b-000000000001", "0198a1b2-0002-7e5f-8a6b-000000000002", "0198a1b2-0003-7e5f-8a6b-000000000003")
  private var clock = 10_000_000L
  private val sleeps = ArrayList<Long>()
  private val changes = intArrayOf(0)
  private val queue by lazy { CaptureQueue(File(folder.root, "savesphere-capture").apply { mkdirs() }) }
  private val hub = FakeHub()

  private fun engine(stopped: () -> Boolean = { false }, port: CaptureHubPort = hub) =
    CaptureUploadEngine(queue, port, "device-1", now = { clock }, random = { 0.5 }, isStopped = stopped, sleep = { sleeps += it }, onQueueChanged = { changes[0] += 1 })

  /** Writes a complete capture the way the intake does. `files` are (name, bytes). */
  private fun capture(key: String, text: String? = "hello", files: List<Pair<String, String>> = emptyList(), url: String? = null): File {
    val dir = File(queue.root, key).apply { mkdirs() }
    File(dir, "files").mkdirs()
    val entries = files.mapIndexed { index, (name, content) ->
      File(dir, "files/${index.toString().padStart(3, '0')}-$name").writeText(content)
      "{\"name\":\"$name\",\"mime\":\"text/plain\",\"size\":${content.toByteArray().size},\"sha256\":\"$sha\",\"relPath\":\"files/${index.toString().padStart(3, '0')}-$name\"}"
    }
    val body = StringBuilder("{\"version\":1,\"idempotencyKey\":\"$key\",\"channel\":\"share-android\",\"clientAt\":\"2026-12-08T10:00:00.000Z\"")
    if (text != null) body.append(",\"text\":${JSONObject.quote(text)}")
    if (url != null) body.append(",\"url\":${JSONObject.quote(url)}")
    body.append(",\"files\":[${entries.joinToString(",")}]}")
    File(dir, "envelope.json").writeText(body.toString())
    return dir
  }

  @Test fun uploadsEachFileThenPostsTheCaptureWithTheSameKeyAndRemovesTheDirectoryOnlyAfterTheReceipt() {
    var directoryWhenPosted = false
    capture(keys[0], files = listOf("a.txt" to "0123456789", "b.txt" to "xyz"))
    hub.hook = { if (it == "posted") directoryWhenPosted = File(queue.root, keys[0]).isDirectory }
    val summary = engine().run()
    assertEquals(1, summary.uploaded)
    assertNull(summary.blocked)
    assertFalse(summary.stopped)
    assertTrue("the directory is kept until the receipt", directoryWhenPosted)
    assertFalse(File(queue.root, keys[0]).exists())
    assertEquals(listOf("create", "chunk:up1:0", "chunk:up1:1", "chunk:up1:2", "complete:up1", "create", "chunk:up2:0", "complete:up2", "post"), hub.calls)
    assertEquals("0123456789", String(hub.uploadedBytes("up1")))
    val body = hub.posted.single()
    assertEquals(keys[0], body.getString("idempotencyKey"))
    assertEquals("share-android", body.getString("channel"))
    assertEquals("device-1", body.getJSONObject("source").getString("deviceId"))
    assertEquals("2026-12-08T10:00:00.000Z", body.getString("clientAt"))
    assertEquals("hello", body.getString("text"))
    assertEquals(listOf("up1", "up2"), (0 until body.getJSONArray("files").length()).map { body.getJSONArray("files").getString(it) })
    assertFalse(body.has("title"))
    assertTrue(changes[0] >= 1)
  }

  @Test fun aTextOnlyCaptureIsPostedWithNoUploads() {
    capture(keys[0], text = "just a note", url = "https://example.com/x")
    assertEquals(1, engine().run().uploaded)
    assertEquals(listOf("post"), hub.calls)
    assertEquals("https://example.com/x", hub.posted.single().getString("url"))
    assertFalse(hub.posted.single().has("files"))
  }

  @Test fun resumesTheSameSessionAfterAKillAndSendsOnlyTheMissingChunks() {
    capture(keys[0], files = listOf("a.txt" to "0123456789"))
    // The previous process opened session up7, stored chunks 0 and 1 and died; its session id is in upload-state.json.
    val session = FakeHub.Session("up7", 10, 4)
    session.chunks[0] = "0123".toByteArray(); session.chunks[1] = "4567".toByteArray()
    hub.sessions["up7"] = session
    queue.recordUpload(keys[0], "files/000-a.txt", UploadRecord("up7", false, null))
    assertEquals(1, engine().run().uploaded)
    assertEquals(listOf("status:up7", "chunk:up7:2", "complete:up7", "post"), hub.calls)
    assertEquals("0123456789", String(hub.uploadedBytes("up7")))
    assertEquals(1, hub.items.size)
  }

  @Test fun theSessionIdIsKeptTheMomentItExistsSoAKillMidUploadResumesIt() {
    capture(keys[0], files = listOf("a.txt" to "0123456789"))
    // The process dies while chunk 1 is on the wire (an unexpected failure from the engine's point of view), after the session id was written.
    hub.hook = { if (it == "chunk:1") throw IllegalStateException("process died") }
    val summary = engine().run()
    assertEquals(0, summary.uploaded)
    assertEquals(UploadRecord("up1", false, null), queue.load(keys[0])!!.uploads["files/000-a.txt"])
    // The next run reuses up1 and sends chunks 1 and 2 only.
    hub.hook = {}
    clock += 10 * 60_000
    hub.calls.clear()
    assertEquals(1, engine().run().uploaded)
    assertEquals(listOf("status:up1", "chunk:up1:1", "chunk:up1:2", "complete:up1", "post"), hub.calls)
    assertEquals(1, hub.sessions.size)
  }

  @Test fun aLostReceiptIsReplayedAsADuplicateWithNoChunkResentAndOneItem() {
    capture(keys[0], files = listOf("a.txt" to "01234567"))
    // The Hub records the capture, then the answer is lost on the way back.
    // (it is lost on every try of this run: the engine retries a transient call inside a run, three times)
    var lose = 3
    hub.hook = { if (it == "posted" && lose > 0) { lose -= 1; throw IOException("connection reset") } }
    val first = engine().run()
    assertEquals(0, first.uploaded)
    assertEquals(1, first.retrying)
    assertTrue(File(queue.root, keys[0]).isDirectory)
    val status = queue.load(keys[0])!!.status
    assertEquals("pending-upload", status.state)
    assertEquals(1, status.attempts)
    assertEquals(clock + 5_000, status.nextAttemptAt)
    assertEquals(true, queue.load(keys[0])!!.uploads["files/000-a.txt"]!!.done)
    // Next run, after the backoff: no upload call at all, the same key is posted, the Hub answers 200 duplicate:true, the directory goes.
    hub.calls.clear()
    clock += 5_000
    val second = engine().run()
    assertEquals(1, second.uploaded)
    assertEquals(listOf("post"), hub.calls)
    assertEquals(4, hub.posted.size)
    assertEquals(setOf(keys[0]), hub.posted.map { it.getString("idempotencyKey") }.toSet())
    assertEquals(1, hub.items.size)
    assertFalse(File(queue.root, keys[0]).exists())
  }

  @Test fun anyReceiptIs2xxIsDoneAndADuplicateTrueOneToo() {
    capture(keys[0], text = "a")
    hub.items[keys[0]] = 1
    assertEquals(1, engine().run().uploaded)
    assertFalse(File(queue.root, keys[0]).exists())
  }

  @Test fun a4xxForOneCaptureMarksThatCaptureFailedAndTheRunGoesOn() {
    capture(keys[0], text = "bad")
    capture(keys[1], text = "good")
    var posts = 0
    hub.hook = { if (it == "post" && posts++ == 0) throw HubStatusException(422, "invalid", "bad-url") }
    val summary = engine().run()
    assertEquals(1, summary.failed)
    assertEquals(1, summary.uploaded)
    assertNull(summary.blocked)
    val failed = queue.load(keys[0])!!
    assertTrue(failed.failed)
    assertEquals("refused", failed.status.failure)
    val marker = JSONObject(File(queue.root, "${keys[0]}/failed.json").readText())
    assertEquals(422, marker.getInt("status"))
    assertEquals("refused", marker.getString("code"))
    assertFalse(File(queue.root, keys[1]).exists())
    // A failed capture is not tried again by a later run (the owner's Retry removes the marker).
    hub.calls.clear()
    assertEquals(0, engine().run().uploaded)
    assertEquals(emptyList<String>(), hub.calls)
  }

  @Test fun a413FailsTheCaptureAsTooLarge() {
    capture(keys[0], files = listOf("a.txt" to "0123"))
    hub.hook = { if (it == "complete") throw HubStatusException(413, "too-large", null) }
    assertEquals(1, engine().run().failed)
    assertEquals("too-large", queue.load(keys[0])!!.status.failure)
  }

  @Test fun a401Or403StopsTheRunKeepsTheQueueAndNeverMarksACaptureFailed() {
    for (refusal in listOf<Throwable>(HubStatusException(403, "category-disabled", null), HubStatusException(401, "unauthorized", null), DeviceRefusedException(BlockReason.DEVICE_REFUSED, "key"), PinMismatchException())) {
      File(queue.root, keys[0]).deleteRecursively(); File(queue.root, keys[1]).deleteRecursively()
      capture(keys[0], files = listOf("a.txt" to "0123"))
      capture(keys[1], text = "second")
      hub.calls.clear()
      hub.hook = { if (it == "create") throw refusal }
      val summary = engine().run()
      assertNotNull(summary.blocked)
      assertEquals(0, summary.uploaded)
      assertEquals(0, summary.failed)
      assertEquals(listOf("create"), hub.calls)
      for (key in keys.take(2)) {
        val kept = queue.load(key)!!
        assertFalse(kept.failed)
        assertEquals(0, kept.status.attempts)
        assertNull(kept.status.nextAttemptAt)
      }
      assertEquals("locally-saved", queue.load(keys[0])!!.status.state)
    }
  }

  @Test fun aTransientFailureRetriesTheCallThenBacksOffAndEndsTheRun() {
    capture(keys[0], text = "first")
    capture(keys[1], text = "second")
    hub.hook = { if (it == "post") throw IOException("down") }
    val summary = engine().run()
    assertEquals(1, summary.retrying)
    assertEquals(0, summary.uploaded)
    // Three tries of the call inside one run (500 ms, 1 s apart), then ONE failed attempt counted; the second capture is not tried (the cause is shared).
    assertEquals(listOf(500L, 1000L), sleeps)
    assertEquals(3, hub.calls.count { it == "post" })
    val first = queue.load(keys[0])!!
    assertEquals(1, first.status.attempts)
    assertEquals(clock + 5_000, first.status.nextAttemptAt)
    assertEquals(0, queue.load(keys[1])!!.status.attempts)
    assertEquals(clock + 5_000, summary.nextWakeAt)
  }

  @Test fun aCallThatFailsOnceIsRetriedInsideTheRunAndCountsNothing() {
    capture(keys[0], files = listOf("a.txt" to "0123"))
    var failed = false
    hub.hook = { if (it == "create" && !failed) { failed = true; throw IOException("blip") } }
    assertEquals(1, engine().run().uploaded)
    assertEquals(listOf(500L), sleeps)
  }

  @Test fun aCaptureWaitingForItsBackoffIsSkippedAndReportedAsTheNextWake() {
    capture(keys[0], text = "waiting")
    queue.setStatus(keys[0], QueueStatus("pending-upload", 2, clock + 60_000, null))
    capture(keys[1], text = "ready")
    val summary = engine().run()
    assertEquals(1, summary.uploaded)
    assertTrue(File(queue.root, keys[0]).isDirectory)
    assertEquals(clock + 60_000, summary.nextWakeAt)
    clock += 60_000
    assertEquals(1, engine().run().uploaded)
  }

  @Test fun aResumedSessionTheHubLostIsReplacedInlineWithoutCountingAFailure() {
    capture(keys[0], files = listOf("a.txt" to "0123"))
    queue.recordUpload(keys[0], "files/000-a.txt", UploadRecord("gone9", false, null))
    assertEquals(1, engine().run().uploaded)
    assertEquals(listOf("status:gone9", "create", "chunk:up1:0", "complete:up1", "post"), hub.calls)
  }

  @Test fun aSessionOfAnotherSizeIsNotResumed() {
    capture(keys[0], files = listOf("a.txt" to "0123"))
    hub.sessions["up9"] = FakeHub.Session("up9", 99, 4)
    queue.recordUpload(keys[0], "files/000-a.txt", UploadRecord("up9", false, null))
    assertEquals(1, engine().run().uploaded)
    assertTrue(hub.calls.contains("create"))
  }

  @Test fun a409OnCompleteSendsWhatIsMissingAndCompletesAgain() {
    capture(keys[0], files = listOf("a.txt" to "01234567"))
    var dropped = false
    hub.hook = { if (it == "complete" && !dropped) { dropped = true; hub.sessions["up1"]!!.chunks.remove(1) } }
    assertEquals(1, engine().run().uploaded)
    assertEquals(listOf("create", "chunk:up1:0", "chunk:up1:1", "complete:up1", "status:up1", "chunk:up1:1", "complete:up1", "post"), hub.calls)
  }

  @Test fun aStopBetweenChunksEndsTheRunKeepsTheSessionAndCountsNothing() {
    capture(keys[0], files = listOf("a.txt" to "0123456789"))
    var stop = false
    hub.hook = { if (it == "chunk:0") stop = true }
    val summary = engine(stopped = { stop }).run()
    assertTrue(summary.stopped)
    assertEquals(0, summary.uploaded)
    val kept = queue.load(keys[0])!!
    assertEquals("locally-saved", kept.status.state)
    assertEquals(0, kept.status.attempts)
    assertEquals("up1", kept.uploads["files/000-a.txt"]!!.uploadId)
    assertEquals(1, hub.calls.count { it.startsWith("chunk") })
  }

  @Test fun aCallCancelledByTheStopIsReportedAsAStopNotAFailedAttempt() {
    capture(keys[0], text = "x")
    var stop = false
    hub.hook = { if (it == "post") { stop = true; throw IOException("Canceled") } }
    val summary = engine(stopped = { stop }).run()
    assertTrue(summary.stopped)
    assertEquals(0, queue.load(keys[0])!!.status.attempts)
    assertEquals(1, hub.calls.count { it == "post" })
  }

  @Test fun aCaptureThatArrivesDuringTheRunIsPickedUpByIt() {
    capture(keys[0], text = "first")
    hub.hook = { if (it == "posted" && hub.posted.size == 1) capture(keys[1], text = "late") }
    val summary = engine().run()
    assertEquals(2, summary.uploaded)
    assertFalse(File(queue.root, keys[1]).exists())
  }

  @Test fun aCaptureTheOwnerDiscardsMidUploadIsGoneAndNothingIsRecreated() {
    capture(keys[0], files = listOf("a.txt" to "0123456789"))
    capture(keys[1], text = "next")
    hub.hook = { if (it == "chunk:1") File(queue.root, keys[0]).deleteRecursively() }
    val summary = engine().run()
    assertEquals(1, summary.uploaded)
    assertEquals(0, summary.failed)
    assertFalse(File(queue.root, keys[0]).exists())
  }

  @Test fun anOversizedTextAndAMissingStagedFileFailTheCaptureWithAClosedCode() {
    capture(keys[0], text = "x".repeat(256 * 1024 + 1))
    val dir = capture(keys[1], files = listOf("a.txt" to "0123"))
    File(dir, "files/000-a.txt").delete()
    val summary = engine().run()
    assertEquals(2, summary.failed)
    assertEquals(emptyList<String>(), hub.calls)
    assertEquals("text-too-large", JSONObject(File(queue.root, "${keys[0]}/failed.json").readText()).getString("code"))
    assertEquals("too-large", queue.load(keys[0])!!.status.failure)
    assertEquals("staged-file-missing", JSONObject(File(queue.root, "${keys[1]}/failed.json").readText()).getString("code"))
  }

  @Test fun theTwentiethFailedAttemptGivesUpAndLeavesTheCaptureForTheOwner() {
    capture(keys[0], text = "x")
    queue.setStatus(keys[0], QueueStatus("pending-upload", 19, null, null))
    hub.hook = { if (it == "post") throw HubStatusException(503, null, null) }
    engine().run()
    val status = queue.load(keys[0])!!.status
    assertEquals("failed", status.state)
    assertEquals("gave-up", status.failure)
    assertEquals(20, status.attempts)
  }

  @Test fun anEmptyQueueIsADoneRunWithNoWake() {
    val summary = engine().run()
    assertEquals(0, summary.uploaded + summary.failed + summary.retrying)
    assertNull(summary.nextWakeAt)
    assertNull(summary.blocked)
  }

  @Test fun theEnginesOwnRunNeverTouchesAnythingButTheThreeStateFilesAndTheDirectory() {
    capture(keys[0], files = listOf("a.txt" to "0123"))
    hub.hook = { if (it == "post") throw IOException("down") }
    engine().run()
    assertEquals(setOf("envelope.json", "files", "state.json", "upload-state.json"), File(queue.root, keys[0]).list()!!.toSet())
  }
}
