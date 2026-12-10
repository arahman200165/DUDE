package expo.modules.dudedevtoolshub

import org.json.JSONException
import org.json.JSONObject
import java.io.File
import java.io.IOException
import java.time.Instant

/** An upload session as the Hub states it (`UploadSession` of `@dude-devtools/contracts/hub`): only the fields the worker reads. */
internal class UploadSessionInfo(val uploadId: String, val state: String, val size: Long, val chunkSize: Long, val chunkCount: Int, val received: List<IntRange>, val blobRef: String?) {
  fun has(index: Int): Boolean = received.any { index in it }
}

/** What the Hub answers to the capture route. Any 2xx is a receipt; [duplicate] is the replay of a key it already holds. */
internal class CaptureReceipt(val status: Int, val duplicate: Boolean)

/**
 * The part of the Hub the upload engine talks to (a fake in `CaptureUploadEngineTest`; [HubDeviceSession] in the worker). Every method is blocking and throws [HubStatusException] for a
 * non-2xx answer, [DeviceRefusedException] when the device cannot authenticate, [PinMismatchException] for a stale pin, or an [IOException] for the network.
 */
internal interface CaptureHubPort {
  fun createUpload(size: Long, sha256: String?, mime: String, name: String): UploadSessionInfo
  fun uploadStatus(uploadId: String): UploadSessionInfo
  fun putChunk(uploadId: String, index: Int, file: File, offset: Long, length: Long)
  /** Completes the session; a long assembly is polled until it ends. Answers the blob reference. */
  fun completeUpload(uploadId: String): String
  /** Posts the capture envelope (the SAME idempotency key on every attempt). */
  fun postCapture(body: JSONObject): CaptureReceipt
}

/** Signs the Hub's device challenge with the Keystore-backed identity. Any failure of it means the device cannot prove itself. */
internal fun interface ChallengeSigner {
  fun sign(keyRef: String, hubInstanceId: String, nonce: String, deviceId: String): String
}

/**
 * One authenticated device session for one worker run (32-SS3, Milestone 903, PD-186 "Worker rules"): the same hello check, challenge, Keystore signature and `ddt_` token as the JavaScript
 * `authenticateMobileDevice`, over ONE reused [PinnedHubTransport.RunSession] (one TLS client). The token lives in this object's memory only and is renewed BEFORE it expires (60 s early, and
 * capped at the 15 minute device-token TTL), not only after a 401; a 401 mid-upload re-authenticates once and sends the same request again (a chunk PUT is idempotent by index). A second
 * 401, or any signing or key failure, is "device refused": the run stops and the queue is kept. Nothing here logs; the token, the nonce and the signature never leave this object.
 */
internal class HubDeviceSession(
  private val target: UploaderTarget,
  private val signer: ChallengeSigner,
  private val http: PinnedHubTransport.RunSession,
  private val now: () -> Long = System::currentTimeMillis,
  private val sleep: (Long) -> Unit = Thread::sleep,
) : CaptureHubPort {
  private var token: String? = null
  private var expiresAt = 0L

  companion object {
    /** `DEVICE_TOKEN_TTL_MS`: no token is trusted for longer than the Hub's own lifetime, whatever its `expiresAt` says. */
    const val TOKEN_TTL_MS = 15 * 60_000L
    /** A token this close to its end is renewed before it is used. */
    const val REFRESH_MARGIN_MS = 60_000L
    private const val ASSEMBLY_POLLS = 600
  }

  // ---- authentication ------------------------------------------------------------------------------------------------------------------

  private fun errorOf(status: Int, body: String): HubStatusException {
    val error = try { JSONObject(body).optJSONObject("error") } catch (_: JSONException) { null }
    return HubStatusException(status, error?.optString("code")?.takeIf { it.isNotEmpty() }, error?.optString("reason")?.takeIf { it.isNotEmpty() })
  }

  private fun unauthenticated(method: String, path: String, body: String?): Pair<Int, String> {
    val answer = http.request(method, path, emptyMap(), body)
    return (answer["status"] as Int) to (answer["body"] as String)
  }

  private fun authenticate() {
    token = null
    val (helloStatus, helloBody) = unauthenticated("GET", "/api/v1/hello", null)
    if (helloStatus != 200) throw errorOf(helloStatus, helloBody)
    val hello = try { JSONObject(helloBody) } catch (_: JSONException) { throw IOException("Hub hello is not JSON") }
    // The authority checks of `checkHello`: the same Hub, the same authority epoch, still the active one.
    val epoch = if (hello.has("authorityEpoch") && !hello.isNull("authorityEpoch")) hello.getLong("authorityEpoch") else 1L
    if (hello.optString("hubInstanceId") != target.hubInstanceId || hello.optString("authorityState", "active") == "transferred" || !hello.optBoolean("bootstrapped", true) || epoch != target.authorityEpoch) {
      throw DeviceRefusedException(BlockReason.HUB_UNAVAILABLE, "authority-changed")
    }
    val (challengeStatus, challengeBody) = unauthenticated("POST", "/api/v1/auth/device/challenge", JSONObject().put("deviceId", target.deviceId).toString())
    if (challengeStatus != 200) throw refusalOrError(challengeStatus, challengeBody)
    val nonce = try { JSONObject(challengeBody).getString("nonce") } catch (_: JSONException) { throw IOException("Hub challenge is malformed") }
    // A deleted or invalid key, an unavailable Keystore: the device cannot prove itself, and only the app can repair it.
    val signature = try { signer.sign(target.keyRef, target.hubInstanceId, nonce, target.deviceId) } catch (_: Throwable) { throw DeviceRefusedException(BlockReason.DEVICE_REFUSED, "key-unavailable") }
    val (tokenStatus, tokenBody) = unauthenticated("POST", "/api/v1/auth/device/token", JSONObject().put("deviceId", target.deviceId).put("nonce", nonce).put("signature", signature).toString())
    if (tokenStatus != 200) throw refusalOrError(tokenStatus, tokenBody)
    val issued = try { JSONObject(tokenBody) } catch (_: JSONException) { throw IOException("Hub token is malformed") }
    val accessToken = issued.optString("accessToken", "")
    if (!Regex("^ddt_[A-Za-z0-9_-]{43}$").matches(accessToken)) throw IOException("Hub token is malformed")
    // The token authority must be the one the hello stated (`authenticateMobileDevice`).
    if (issued.has("authorityEpoch") && !issued.isNull("authorityEpoch") && issued.getLong("authorityEpoch") != epoch) throw DeviceRefusedException(BlockReason.HUB_UNAVAILABLE, "authority-changed")
    val issuedAt = now()
    val stated = try { Instant.parse(issued.getString("expiresAt")).toEpochMilli() } catch (_: Exception) { 0L }
    expiresAt = minOf(stated, issuedAt + TOKEN_TTL_MS)
    if (expiresAt <= issuedAt) throw IOException("Hub returned an expired token")
    token = accessToken
  }

  /** 4xx on the challenge or the token route is the Hub refusing THIS device; anything else is the network's or the Hub's trouble. */
  private fun refusalOrError(status: Int, body: String): IOException =
    if (status in 400..499 && status != 408 && status != 425 && status != 429) DeviceRefusedException(BlockReason.DEVICE_REFUSED, "device-refused") else errorOf(status, body)

  private fun bearer(): String {
    val current = token
    if (current == null || expiresAt - now() <= REFRESH_MARGIN_MS) authenticate()
    return token!!
  }

  /** One authenticated call; a 401 re-authenticates ONCE and sends the same request again, a second 401 means the device is refused. */
  private fun <T> authed(call: (String) -> Pair<Int, String>, parse: (Int, String) -> T): T {
    var answer = call(bearer())
    if (answer.first == 401) {
      authenticate()
      answer = call(token!!)
      if (answer.first == 401) throw DeviceRefusedException(BlockReason.DEVICE_REFUSED, "device-refused")
    }
    if (answer.first !in 200..299) throw errorOf(answer.first, answer.second)
    return parse(answer.first, answer.second)
  }

  private fun json(method: String, path: String, body: String?): Pair<Int, JSONObject> =
    authed({ bearerValue -> val a = http.request(method, path, mapOf("Authorization" to "Bearer $bearerValue"), body); (a["status"] as Int) to (a["body"] as String) }) { status, text ->
      status to (try { JSONObject(text) } catch (_: JSONException) { throw IOException("Hub answer is not a JSON object") })
    }

  // ---- uploads -------------------------------------------------------------------------------------------------------------------------

  private fun sessionOf(json: JSONObject): UploadSessionInfo {
    val received = json.optJSONArray("received")
    val ranges = (0 until (received?.length() ?: 0)).map { received!!.getJSONArray(it).let { range -> range.getInt(0)..range.getInt(1) } }
    val blobRef = json.optJSONObject("blob")?.optString("blobRef")?.takeIf { it.isNotEmpty() }
    return UploadSessionInfo(json.getString("uploadId"), json.getString("state"), json.getLong("size"), json.getLong("chunkSize"), json.getInt("chunkCount"), ranges, blobRef)
  }

  override fun createUpload(size: Long, sha256: String?, mime: String, name: String): UploadSessionInfo {
    val body = JSONObject().put("size", size).put("mime", mime).put("name", name.take(255))
    if (sha256 != null) body.put("sha256", sha256)
    return sessionOf(json("POST", "/api/v1/uploads", body.toString()).second)
  }

  override fun uploadStatus(uploadId: String): UploadSessionInfo = sessionOf(json("GET", "/api/v1/uploads/$uploadId", null).second)

  override fun putChunk(uploadId: String, index: Int, file: File, offset: Long, length: Long) {
    val sha256 = http.sha256Range(file, offset, length)
    authed(
      { bearerValue -> val a = http.putFileRange("/api/v1/uploads/$uploadId/chunks/$index", bearerValue, file, offset, length, sha256); (a["status"] as Int) to (a["body"] as String) },
    ) { _, _ -> Unit }
  }

  override fun completeUpload(uploadId: String): String {
    for (poll in 0 until ASSEMBLY_POLLS) {
      val answer = json("POST", "/api/v1/uploads/$uploadId/complete", null).second
      when (answer.optString("state")) {
        "complete" -> return answer.getString("blobRef")
        "completing" -> sleep(minOf(15_000L, 500L shl minOf(poll, 5)))
        else -> throw UploadAbandonedException("The upload is ${answer.optString("state")}")
      }
    }
    throw IOException("The Hub is still assembling the upload")
  }

  override fun postCapture(body: JSONObject): CaptureReceipt {
    val (status, answer) = json("POST", "/api/v1/savesphere/captures", body.toString())
    return CaptureReceipt(status, answer.optBoolean("duplicate", false))
  }
}
