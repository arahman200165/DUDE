package expo.modules.dudedevtoolshub

import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.tls.HandshakeCertificates
import okhttp3.tls.HeldCertificate
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeNoException
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File
import java.io.IOException
import java.nio.file.Files
import java.security.MessageDigest
import java.util.Random

/**
 * The streaming binary transport of the SaveSphere capture path (32-SS3, Milestone 902, PD-186), adversarially. Plain JVM: no Android class. A range of a private file goes out as a raw PUT with
 * an exact `Content-Length`; a wrong pin fails closed with ZERO HTTP requests; every closed validation (path, bearer, hash header, range, file location) refuses before a socket exists.
 */
class FileRangeTest {
  @get:Rule val folder = TemporaryFolder()
  private val token = "ddt_${"A".repeat(43)}"
  private val chunkPath = "/api/v1/uploads/up1/chunks/0"
  private val cert: HeldCertificate = HeldCertificate.Builder().commonName("localhost").addSubjectAlternativeName("localhost").build()

  private fun serve(): MockWebServer = MockWebServer().apply {
    useHttps(HandshakeCertificates.Builder().heldCertificate(cert).build().sslSocketFactory(), false)
    start()
  }
  private fun originOf(server: MockWebServer) = "https://localhost:${server.port}/"
  private val pins get() = listOf(certificatePin(cert.certificate))
  private val json = { MockResponse().setHeader("Content-Type", "application/json").setBody("{\"ok\":true}") }
  private fun transport() = PinnedHubTransport { }
  private fun fileOf(size: Int): File = File(folder.root, "chunk.bin").also { file -> file.writeBytes(ByteArray(size).also { Random(42).nextBytes(it) }) }
  private fun sha(bytes: ByteArray) = MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") { "%02x".format(it) }

  @Test fun streamsExactlyTheRangeWithAnExactContentLengthAndTheOnlyTwoCredentialsItMayCarry() {
    val file = fileOf(3 * 1024 * 1024 + 777)
    val offset = 100_000L
    val length = 2L * 1024 * 1024 + 13
    val expected = file.readBytes().copyOfRange(offset.toInt(), (offset + length).toInt())
    serve().use { server ->
      server.enqueue(json())
      val result = transport().putFileRange(originOf(server), pins, chunkPath, token, file, offset, length, sha(expected), null)
      assertEquals(200, result["status"])
      val request = server.takeRequest()
      assertEquals("PUT", request.method)
      assertEquals(chunkPath, request.path)
      assertEquals(length, request.getHeader("Content-Length")!!.toLong())
      assertEquals(null, request.getHeader("Transfer-Encoding"))
      assertEquals("application/octet-stream", request.getHeader("Content-Type"))
      assertEquals("Bearer $token", request.getHeader("Authorization"))
      assertEquals(sha(expected), request.getHeader("X-Chunk-SHA256"))
      assertArrayEquals(expected, request.body.readByteArray())
    }
  }

  @Test fun theIngestChunkRouteAndAMissingHashAreAccepted() {
    val file = fileOf(1000)
    serve().use { server ->
      server.enqueue(json())
      transport().putFileRange(originOf(server), pins, "/api/v1/ingest/uploads/up1/chunks/12", token, file, 0, 1000, null, null)
      val request = server.takeRequest()
      assertEquals(null, request.getHeader("X-Chunk-SHA256"))
      assertEquals(1000, request.body.size)
    }
  }

  @Test fun aWrongPinFailsClosedWithZeroHttpRequests() {
    val file = fileOf(4096)
    serve().use { server ->
      server.enqueue(json())
      val wrong = listOf("B".repeat(43))
      assertThrows(IOException::class.java) { transport().putFileRange(originOf(server), wrong, chunkPath, token, file, 0, 4096, null, null) }
      assertEquals(0, server.requestCount)
    }
  }

  @Test fun anotherCertificateWithTheRightPinListOfTheFirstFailsClosedToo() {
    val other = HeldCertificate.Builder().commonName("localhost").addSubjectAlternativeName("localhost").build()
    val file = fileOf(4096)
    MockWebServer().use { server ->
      server.useHttps(HandshakeCertificates.Builder().heldCertificate(other).build().sslSocketFactory(), false)
      server.start()
      server.enqueue(json())
      assertThrows(IOException::class.java) { transport().putFileRange(originOf(server), pins, chunkPath, token, file, 0, 4096, null, null) }
      assertEquals(0, server.requestCount)
    }
  }

  @Test fun everyClosedValidationRefusesBeforeAnySocketExists() {
    val file = fileOf(4096)
    serve().use { server ->
      val bad = listOf<() -> Unit>(
        { transport().putFileRange(originOf(server), pins, "/api/v1/hello", token, file, 0, 10, null, null) },
        { transport().putFileRange(originOf(server), pins, "/api/v1/uploads/up1/chunks/0/../../x", token, file, 0, 10, null, null) },
        { transport().putFileRange(originOf(server), pins, "/api/v1/uploads/up1/complete", token, file, 0, 10, null, null) },
        { transport().putFileRange(originOf(server), pins, "/api/v1/uploads/up1/chunks/x", token, file, 0, 10, null, null) },
        { transport().putFileRange(originOf(server), pins, chunkPath, "dit_${"A".repeat(43)}", file, 0, 10, null, null) },
        { transport().putFileRange(originOf(server), pins, chunkPath, "ddt_short", file, 0, 10, null, null) },
        { transport().putFileRange(originOf(server), pins, chunkPath, token, file, 0, 10, "NOT-A-HASH", null) },
        { transport().putFileRange(originOf(server), pins, chunkPath, token, file, -1, 10, null, null) },
        { transport().putFileRange(originOf(server), pins, chunkPath, token, file, 0, 0, null, null) },
        { transport().putFileRange(originOf(server), pins, chunkPath, token, file, 4000, 100, null, null) },
        { transport().putFileRange(originOf(server), pins, chunkPath, token, file, 0, 4097, null, null) },
        { transport().putFileRange("http://localhost:${server.port}/", pins, chunkPath, token, file, 0, 10, null, null) },
      )
      for (call in bad) assertThrows(IllegalArgumentException::class.java) { call() }
      assertEquals(0, server.requestCount)
    }
  }

  @Test fun aRangeOverThirtyTwoMiBIsRefusedEvenInsideALargeEnoughFile() {
    val file = File(folder.root, "big.bin")
    java.io.RandomAccessFile(file, "rw").use { it.setLength(PinnedHubTransport.MAX_CHUNK_BYTES + 1024) }
    serve().use { server ->
      assertThrows(IllegalArgumentException::class.java) { transport().putFileRange(originOf(server), pins, chunkPath, token, file, 0, PinnedHubTransport.MAX_CHUNK_BYTES + 1, null, null) }
      assertThrows(IllegalArgumentException::class.java) { transport().sha256Range(file, 0, PinnedHubTransport.MAX_CHUNK_BYTES + 1) }
      assertEquals(0, server.requestCount)
    }
  }

  @Test fun aRedirectFromTheHubIsRefused() {
    val file = fileOf(100)
    serve().use { server ->
      server.enqueue(MockResponse().setResponseCode(307).setHeader("Location", "https://localhost:${server.port}/elsewhere"))
      assertThrows(IOException::class.java) { transport().putFileRange(originOf(server), pins, chunkPath, token, file, 0, 100, null, null) }
      assertEquals(1, server.requestCount)
    }
  }

  @Test fun anAnswerThatIsNotJsonIsRefused() {
    val file = fileOf(100)
    serve().use { server ->
      server.enqueue(MockResponse().setHeader("Content-Type", "text/html").setBody("<html></html>"))
      assertThrows(IOException::class.java) { transport().putFileRange(originOf(server), pins, chunkPath, token, file, 0, 100, null, null) }
    }
  }

  @Test fun sha256RangeHashesExactlyTheRange() {
    val file = fileOf(200_000)
    val bytes = file.readBytes()
    assertEquals(sha(bytes.copyOfRange(5, 150_005)), transport().sha256Range(file, 5, 150_000))
    assertEquals(sha(bytes), transport().sha256Range(file, 0, 200_000))
    assertThrows(IllegalArgumentException::class.java) { transport().sha256Range(file, 199_999, 2) }
  }

  // ---- privateFile: the only places a range may be read from -------------------------------------------------------------------

  private fun roots(): Pair<File, List<File>> {
    val capture = File(folder.root, "files/savesphere-capture").apply { mkdirs() }
    val cache = File(folder.root, "cache").apply { mkdirs() }
    return capture to listOf(capture, cache)
  }

  @Test fun aFileInsideTheCaptureQueueOrTheCacheIsAdmitted() {
    val (capture, roots) = roots()
    val inQueue = File(capture, "k/files/000-a.bin").also { it.parentFile.mkdirs(); it.writeText("x") }
    val inCache = File(roots[1], "picked.bin").also { it.writeText("x") }
    assertEquals(inQueue.toPath().toRealPath().toFile(), resolvePrivateFile(inQueue.path, roots))
    assertEquals(inCache.toPath().toRealPath().toFile(), resolvePrivateFile(inCache.path, roots))
  }

  @Test fun everythingElseIsRefusedWithOneMessageThatNamesNoPath() {
    val (capture, roots) = roots()
    val inside = File(capture, "k/a.bin").also { it.parentFile.mkdirs(); it.writeText("x") }
    val outside = File(folder.root, "files/databases/dude-devtools.db").also { it.parentFile.mkdirs(); it.writeText("secret") }
    val sibling = File(folder.root, "files/savesphere-capture-evil/a.bin").also { it.parentFile.mkdirs(); it.writeText("x") }
    val traversal = "${capture.path}/k/../../databases/dude-devtools.db"
    val refused = listOf("", "   ", outside.path, sibling.path, traversal, capture.path, File(capture, "k").path, File(capture, "missing.bin").path, "relative/path.bin", "a\u0000b")
    for (path in refused) {
      val error = assertThrows(IllegalArgumentException::class.java) { resolvePrivateFile(path, roots) }
      assertEquals("File outside the capture queue", error.message)
    }
    assertTrue(inside.isFile)
  }

  @Test fun aSymbolicLinkInsideTheQueueCannotReachOutsideIt() {
    val (capture, roots) = roots()
    val outside = File(folder.root, "files/databases/dude-devtools.db").also { it.parentFile.mkdirs(); it.writeText("secret") }
    val link = File(capture, "k/link.bin").also { it.parentFile.mkdirs() }
    try { Files.createSymbolicLink(link.toPath(), outside.toPath()) } catch (error: Exception) { assumeNoException("symbolic links are unavailable here", error) }
    assertThrows(IllegalArgumentException::class.java) { resolvePrivateFile(link.path, roots) }
  }

  // ---- logs: this transport keeps every secret out of them by never logging --------------------------------------------------------

  @Test fun theBinaryTransportSourcesNeverLog() {
    val dir = File("src/main/java/expo/modules/dudedevtoolshub")
    for (name in listOf("PinnedHubTransport.kt", "PrivateFiles.kt", "UploaderTarget.kt")) {
      val text = File(dir, name).readText()
      assertTrue("$name must not log", !Regex("\\bLog\\.|println\\(|printStackTrace|Timber").containsMatchIn(text))
    }
  }
}
