package expo.modules.dudedevtoolshub

import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import okhttp3.tls.HandshakeCertificates
import okhttp3.tls.HeldCertificate
import org.bouncycastle.crypto.params.Ed25519PrivateKeyParameters
import org.bouncycastle.crypto.signers.Ed25519Signer
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File
import java.io.IOException
import java.security.MessageDigest
import java.security.SecureRandom
import java.time.Instant
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger

/**
 * The device session of the background worker against a pinned TLS server (32-SS3, Milestone 903, PD-186 "Worker rules"): the same hello, challenge, signature and token as the JavaScript
 * client, over ONE reused connection, with the token renewed before it expires and a stop that cancels the call in flight. Plain JVM: the Keystore is replaced by a seed in memory.
 */
class HubDeviceSessionTest {
  @get:Rule val folder = TemporaryFolder()
  private val cert: HeldCertificate = HeldCertificate.Builder().commonName("localhost").addSubjectAlternativeName("localhost").build()
  private val hubId = "0198a1b2-c3d4-7e5f-8a6b-111111111111"
  private val deviceId = "0198a1b2-c3d4-7e5f-8a6b-7c8d9e0f1a2b"
  private val keyRef = "${"k".repeat(43)}.0198a1b2-c3d4-7e5f-8a6b-222222222222"
  private val seed = ByteArray(32).also { SecureRandom().nextBytes(it) }
  private val publicKey = Ed25519PrivateKeyParameters(seed, 0).generatePublicKey()
  private var clock = 1_800_000_000_000L
  private val sleeps = ArrayList<Long>()
  private val tokensIssued = AtomicInteger()
  private val sessions = ArrayList<PinnedHubTransport.RunSession>()
  private val servers = ArrayList<MockWebServer>()
  private val requests = java.util.Collections.synchronizedList(ArrayList<RecordedRequest>())
  private val signed = ArrayList<List<String>>()
  @Volatile private var helloEpoch = 3
  @Volatile private var helloHub = hubId
  @Volatile private var helloState = "active"
  @Volatile private var tokenLifetimeMs = 15 * 60_000L
  @Volatile private var challengeStatus = 200
  @Volatile private var signatureValid = true
  @Volatile private var chunkResponder: (RecordedRequest, Int) -> MockResponse = { _, _ -> json("{\"uploadId\":\"up1\",\"index\":0,\"size\":4,\"sha256\":\"${"a".repeat(64)}\",\"duplicate\":false,\"receivedChunks\":1,\"receivedBytes\":4,\"expiresAt\":\"2027-01-01T00:00:00Z\"}") }
  @Volatile private var createDelayMs = 0L
  private val chunkCalls = AtomicInteger()

  @After fun close() { sessions.forEach { it.close() }; servers.forEach { runCatching { it.shutdown() } } }

  private fun json(body: String, code: Int = 200) = MockResponse().setResponseCode(code).setHeader("Content-Type", "application/json").setBody(body)
  private fun token(n: Int) = "ddt_" + n.toString().padStart(43, 'T')

  private fun serve(): MockWebServer {
    val server = MockWebServer()
    server.useHttps(HandshakeCertificates.Builder().heldCertificate(cert).build().sslSocketFactory(), false)
    server.dispatcher = object : Dispatcher() {
      override fun dispatch(request: RecordedRequest): MockResponse {
        requests += request
        val path = request.path!!
        return when {
          request.method == "GET" && path == "/api/v1/hello" -> json("{\"hubInstanceId\":\"$helloHub\",\"authorityEpoch\":$helloEpoch,\"authorityState\":\"$helloState\",\"bootstrapped\":true,\"environmentId\":\"e\"}")
          path == "/api/v1/auth/device/challenge" -> if (challengeStatus == 200) json("{\"nonce\":\"nonce-${tokensIssued.get() + 1}\",\"expiresAt\":\"2027-01-01T00:00:00Z\"}") else json("{\"error\":{\"code\":\"x\",\"message\":\"m\"}}", challengeStatus)
          path == "/api/v1/auth/device/token" -> {
            val body = JSONObject(request.body.readUtf8())
            val message = DeviceProof.challenge(hubId, body.getString("nonce"), body.getString("deviceId"))
            val verifier = Ed25519Signer().apply { init(false, publicKey); update(message.toByteArray(), 0, message.length) }
            val ok = verifier.verifySignature(java.util.Base64.getUrlDecoder().decode(body.getString("signature")))
            if (!ok) json("{\"error\":{\"code\":\"unauthorized\",\"message\":\"bad signature\"}}", 401)
            else json("{\"accessToken\":\"${token(tokensIssued.incrementAndGet())}\",\"expiresAt\":\"${Instant.ofEpochMilli(clock + tokenLifetimeMs)}\",\"authorityEpoch\":$helloEpoch}")
          }
          request.method == "GET" && path == "/api/v1/uploads/up1" -> json("{\"uploadId\":\"up1\",\"state\":\"open\",\"size\":8,\"chunkSize\":4,\"chunkCount\":2,\"received\":[[0,0]],\"blob\":null}")
          request.method == "POST" && path == "/api/v1/uploads" -> json("{\"uploadId\":\"up1\",\"state\":\"open\",\"size\":8,\"chunkSize\":4,\"chunkCount\":2,\"received\":[],\"blob\":null}").also { if (createDelayMs > 0) it.setBodyDelay(createDelayMs, TimeUnit.MILLISECONDS) }
          request.method == "PUT" && path.startsWith("/api/v1/uploads/up1/chunks/") -> chunkResponder(request, chunkCalls.incrementAndGet())
          path == "/api/v1/savesphere/captures" -> if (request.getHeader("Authorization") == null) json("{}", 401) else json("{\"itemId\":\"i\",\"key\":\"k\",\"channel\":\"quick\",\"outcome\":\"created\",\"duplicate\":${requests.count { it.path == path } > 1}}", if (requests.count { it.path == path } > 1) 200 else 201)
          else -> json("{\"error\":{\"code\":\"not-found\",\"message\":\"m\"}}", 404)
        }
      }
    }
    server.start()
    servers += server
    return server
  }

  private fun target(server: MockWebServer, pins: List<String> = listOf(certificatePin(cert.certificate)), epoch: Int = 3) = UploaderTarget.parse(
    "{\"version\":1,\"hubUrl\":\"https://localhost:${server.port}\",\"pins\":${pins.joinToString(",", "[", "]") { "\"$it\"" }},\"publicCaDomain\":null,\"deviceId\":\"$deviceId\",\"hubInstanceId\":\"$hubId\",\"authorityEpoch\":$epoch,\"keyRef\":\"$keyRef\"}",
  )

  private val signer = ChallengeSigner { ref, hub, nonce, device ->
    signed += listOf(ref, hub, nonce, device)
    if (!signatureValid) throw IllegalStateException("key was deleted")
    b64(DeviceProof.sign(seed, DeviceProof.challenge(hub, nonce, device)))
  }

  private fun session(server: MockWebServer = serve(), pins: List<String> = listOf(certificatePin(cert.certificate)), signer: ChallengeSigner = this.signer, epoch: Int = 3): HubDeviceSession {
    val target = target(server, pins, epoch)
    val http = PinnedHubTransport { }.runSession(target.hubUrl, target.pins, target.publicCaDomain)
    sessions += http
    return HubDeviceSession(target, signer, http, now = { clock }, sleep = { sleeps += it })
  }

  private fun file(content: String) = File(folder.root, "chunk.bin").also { it.writeText(content) }

  @Test fun authenticatesWithTheHelloTheChallengeAndTheKeystoreSignatureThenCallsWithTheBearer() {
    val hub = session()
    val created = hub.createUpload(8, "c".repeat(64), "text/plain", "a.txt")
    assertEquals("up1", created.uploadId)
    assertEquals(2, created.chunkCount)
    assertEquals(listOf(listOf(keyRef, hubId, "nonce-1", deviceId)), signed)
    val paths = requests.map { "${it.method} ${it.path}" }
    assertEquals(listOf("GET /api/v1/hello", "POST /api/v1/auth/device/challenge", "POST /api/v1/auth/device/token", "POST /api/v1/uploads"), paths)
    assertEquals(null, requests[0].getHeader("Authorization"))
    assertEquals("Bearer ${token(1)}", requests[3].getHeader("Authorization"))
    val create = JSONObject(requests[3].body.readUtf8())
    assertEquals(8, create.getInt("size"))
    assertEquals("text/plain", create.getString("mime"))
    assertEquals("a.txt", create.getString("name"))
    assertEquals("c".repeat(64), create.getString("sha256"))
  }

  @Test fun oneClientAndOneConnectionServeTheWholeRun() {
    val hub = session()
    hub.createUpload(8, null, "text/plain", "a.txt")
    hub.uploadStatus("up1")
    hub.postCapture(JSONObject().put("idempotencyKey", "k"))
    assertTrue("requests share a connection", requests.maxOf { it.sequenceNumber } >= 4)
    assertEquals(1, tokensIssued.get())
  }

  @Test fun streamsAChunkWithItsHashAndTheBearer() {
    val hub = session()
    hub.createUpload(8, null, "text/plain", "a.txt")
    val chunk = file("01234567")
    hub.putChunk("up1", 1, chunk, 4, 4)
    val request = requests.last()
    assertEquals("PUT", request.method)
    assertEquals("/api/v1/uploads/up1/chunks/1", request.path)
    assertEquals("4567", request.body.readUtf8())
    assertEquals(MessageDigest.getInstance("SHA-256").digest("4567".toByteArray()).joinToString("") { "%02x".format(it) }, request.getHeader("X-Chunk-SHA256"))
    assertEquals("Bearer ${token(1)}", request.getHeader("Authorization"))
  }

  @Test fun refreshesTheTokenBeforeItExpiresNotOnlyAfterA401() {
    val hub = session()
    hub.uploadStatus("up1")
    assertEquals(1, tokensIssued.get())
    clock += 13 * 60_000 // 2 minutes left: outside the 60 s margin, the same token is used
    hub.uploadStatus("up1")
    assertEquals(1, tokensIssued.get())
    clock += 60_001 // less than 60 s left: renewed BEFORE the call
    hub.uploadStatus("up1")
    assertEquals(2, tokensIssued.get())
    val statuses = requests.filter { it.path == "/api/v1/uploads/up1" }.map { it.getHeader("Authorization") }
    assertEquals(listOf(token(1), token(1), token(2)).map { "Bearer $it" }, statuses)
  }

  @Test fun aTokenIsNeverTrustedLongerThanTheHubsOwnLifetime() {
    tokenLifetimeMs = 24 * 60 * 60_000L
    val hub = session()
    hub.uploadStatus("up1")
    clock += 14 * 60_000 + 1_000
    hub.uploadStatus("up1")
    assertEquals(2, tokensIssued.get())
  }

  @Test fun a401MidUploadReauthenticatesOnceAndSendsTheSameChunkAgain() {
    val hub = session()
    hub.createUpload(8, null, "text/plain", "a.txt")
    chunkResponder = { request, n -> if (n == 1) json("{\"error\":{\"code\":\"unauthorized\",\"message\":\"expired\"}}", 401) else json("{\"uploadId\":\"up1\",\"index\":0,\"size\":4,\"sha256\":\"${"a".repeat(64)}\",\"duplicate\":false,\"receivedChunks\":1,\"receivedBytes\":4,\"expiresAt\":\"2027-01-01T00:00:00Z\"}") }
    hub.putChunk("up1", 0, file("01234567"), 0, 4)
    assertEquals(2, tokensIssued.get())
    val chunks = requests.filter { it.method == "PUT" }
    assertEquals(2, chunks.size)
    assertEquals("Bearer ${token(1)}", chunks[0].getHeader("Authorization"))
    assertEquals("Bearer ${token(2)}", chunks[1].getHeader("Authorization"))
    assertEquals("0123", chunks[1].body.readUtf8())
  }

  @Test fun aSecond401IsTheDeviceBeingRefused() {
    val hub = session()
    hub.createUpload(8, null, "text/plain", "a.txt")
    chunkResponder = { _, _ -> json("{\"error\":{\"code\":\"unauthorized\",\"message\":\"no\"}}", 401) }
    val refused = assertThrows(DeviceRefusedException::class.java) { hub.putChunk("up1", 0, file("01234567"), 0, 4) }
    assertEquals(BlockReason.DEVICE_REFUSED, refused.block)
    assertEquals(2, tokensIssued.get())
    assertEquals(2, requests.count { it.method == "PUT" })
  }

  @Test fun aKeyThatCannotSignIsADeviceRefusedAndNoTokenIsAsked() {
    signatureValid = false
    val hub = session()
    val refused = assertThrows(DeviceRefusedException::class.java) { hub.createUpload(8, null, "text/plain", "a.txt") }
    assertEquals(BlockReason.DEVICE_REFUSED, refused.block)
    assertEquals(0, requests.count { it.path == "/api/v1/auth/device/token" })
    val io = ChallengeSigner { _, _, _, _ -> throw IOException("wrapped seed file is gone") }
    val second = session(signer = io)
    assertThrows(DeviceRefusedException::class.java) { second.uploadStatus("up1") }
  }

  @Test fun aHubThatIsNotTheEnrolledOneOrHasMovedAuthorityIsRefusedBeforeAnyChallenge() {
    helloHub = "0198a1b2-c3d4-7e5f-8a6b-999999999999"
    assertThrows(DeviceRefusedException::class.java) { session().uploadStatus("up1") }
    helloHub = hubId
    helloEpoch = 4
    assertThrows(DeviceRefusedException::class.java) { session().uploadStatus("up1") }
    helloEpoch = 3
    helloState = "transferred"
    assertThrows(DeviceRefusedException::class.java) { session().uploadStatus("up1") }
    assertEquals(0, requests.count { it.path == "/api/v1/auth/device/challenge" })
  }

  @Test fun aChallengeTheHubRefusesIsTheDeviceRefusedAndAServerErrorIsTransient() {
    challengeStatus = 403
    assertThrows(DeviceRefusedException::class.java) { session().uploadStatus("up1") }
    challengeStatus = 500
    val error = assertThrows(HubStatusException::class.java) { session().uploadStatus("up1") }
    assertEquals(500, error.status)
    assertTrue(CaptureVerdicts.isTransient(error))
    challengeStatus = 429
    assertTrue(CaptureVerdicts.isTransient(assertThrows(HubStatusException::class.java) { session().uploadStatus("up1") }))
  }

  @Test fun aWrongPinFailsClosedWithZeroRequestsAndIsClassifiedAsAStop() {
    val server = serve()
    val hub = session(server, pins = listOf("B".repeat(43)))
    val error = assertThrows(IOException::class.java) { hub.uploadStatus("up1") }
    assertEquals(0, requests.size)
    assertTrue(CaptureVerdicts.classify(error, Step.UPLOAD, false) is Verdict.Blocked)
  }

  @Test fun stoppingCancelsTheCallInFlightInsteadOfWaitingForItsTimeout() {
    createDelayMs = 20_000
    val hub = session()
    hub.uploadStatus("up1") // authenticates, so the next call is the slow one
    val failure = java.util.concurrent.atomic.AtomicReference<Throwable>()
    val started = System.nanoTime()
    val worker = Thread { try { hub.createUpload(8, null, "text/plain", "a.txt") } catch (error: Throwable) { failure.set(error) } }
    worker.start()
    Thread.sleep(400)
    sessions.single().cancel()
    worker.join(5_000)
    assertFalse("the call returned", worker.isAlive)
    assertTrue("cancelled within seconds, not after the 15 s timeout", System.nanoTime() - started < 8_000_000_000L)
    assertTrue(failure.get() is IOException)
    // After a cancel nothing is sent again.
    val before = requests.size
    assertThrows(IOException::class.java) { hub.uploadStatus("up1") }
    assertEquals(before, requests.size)
  }

  @Test fun theCaptureReceiptIs201FirstAnd200DuplicateOnAReplay() {
    val hub = session()
    val first = hub.postCapture(JSONObject().put("idempotencyKey", "k"))
    assertEquals(201, first.status)
    assertFalse(first.duplicate)
    val replay = hub.postCapture(JSONObject().put("idempotencyKey", "k"))
    assertEquals(200, replay.status)
    assertTrue(replay.duplicate)
  }

  @Test fun anErrorEnvelopeBecomesAStatusWithItsClosedCodeAndNeverItsMessage() {
    val hub = session()
    val error = assertThrows(HubStatusException::class.java) { hub.uploadStatus("nope") }
    assertEquals(404, error.status)
    assertEquals("not-found", error.code)
    assertEquals("Hub answered 404", error.message)
  }

  @Test fun completeWaitsForAnAssemblyThatIsStillRunning() {
    val answers = ArrayDeque(listOf("completing", "completing", "complete"))
    val server = MockWebServer().also { servers += it }
    server.useHttps(HandshakeCertificates.Builder().heldCertificate(cert).build().sslSocketFactory(), false)
    server.dispatcher = object : Dispatcher() {
      override fun dispatch(request: RecordedRequest): MockResponse = when (request.path) {
        "/api/v1/hello" -> json("{\"hubInstanceId\":\"$hubId\",\"authorityEpoch\":3,\"authorityState\":\"active\",\"bootstrapped\":true}")
        "/api/v1/auth/device/challenge" -> json("{\"nonce\":\"n\",\"expiresAt\":\"2027-01-01T00:00:00Z\"}")
        "/api/v1/auth/device/token" -> json("{\"accessToken\":\"${token(1)}\",\"expiresAt\":\"${Instant.ofEpochMilli(clock + 900_000)}\"}")
        else -> { val state = answers.removeFirst(); json("{\"uploadId\":\"up1\",\"state\":\"$state\",\"blobRef\":\"upload:up1\"}") }
      }
    }
    server.start()
    assertEquals("upload:up1", session(server).completeUpload("up1"))
    assertEquals(listOf(500L, 1000L), sleeps)
  }
}
