package expo.modules.dudedevtoolshub

import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import expo.modules.kotlin.exception.Exceptions
import expo.modules.kotlin.exception.CodedException

class DudeDevToolsHubModule : Module() {
  private val context get() = appContext.reactContext ?: throw Exceptions.ReactContextLost()
  private val identity by lazy { DeviceIdentity(appContext.reactContext ?: throw Exceptions.ReactContextLost()) }
  private val transport by lazy { PinnedHubTransport { sendEvent("socket", it) } }
  private fun <T> identityCall(fn: () -> T): T = try { fn() } catch (error: IllegalArgumentException) {
    throw CodedException("ERR_IDENTITY_INPUT", "Invalid device identity proof input.", null)
  } catch (error: Throwable) {
    throw CodedException("ERR_KEY_UNAVAILABLE", "Android device signing identity is unavailable. Review a new pairing to repair this device.", null)
  }
  override fun definition() = ModuleDefinition {
    Name("DudeDevToolsHub")
    Events("socket")
    AsyncFunction("prepareKey") { environmentId: String, installId: String -> identityCall { identity.prepare(environmentId, installId) } }
    AsyncFunction("publicKey") { ref: String -> identityCall { identity.publicKey(ref) } }
    AsyncFunction("signEnrollment") { ref: String, hub: String, code: String, device: String -> identityCall { identity.signEnrollment(ref, hub, code, device) } }
    AsyncFunction("signChallenge") { ref: String, hub: String, nonce: String, device: String -> identityCall { identity.signChallenge(ref, hub, nonce, device) } }
    AsyncFunction("deleteKey") { ref: String -> identityCall { identity.delete(ref) } }
    AsyncFunction("randomBytes") { length: Int -> identity.randomBytes(length) }
    Function("randomBytesSync") { length: Int -> identity.randomBytes(length) }
    AsyncFunction("certificatePin") { pem: String -> PinnedHubTransport.pemPin(pem) }
    AsyncFunction("request") { origin: String, pins: List<String>, method: String, path: String, headers: Map<String, String>, body: String?, publicCaDomain: String? -> transport.request(origin, pins, method, path, headers, body, publicCaDomain) }
    // A file range crosses the bridge as a path plus [offset, length], never as bytes; `resolvePrivateFile` admits only the capture queue and the cache folder (32-SS3, PD-186).
    AsyncFunction("putFileRange") { origin: String, pins: List<String>, path: String, token: String, filePath: String, range: List<Double>, sha256: String?, publicCaDomain: String? ->
      require(range.size == 2) { "Invalid file range" }
      transport.putFileRange(origin, pins, path, token, resolvePrivateFile(filePath, privateFileRoots(context)), range[0].toLong(), range[1].toLong(), sha256, publicCaDomain)
    }
    AsyncFunction("sha256Range") { filePath: String, offset: Double, length: Double -> transport.sha256Range(resolvePrivateFile(filePath, privateFileRoots(context)), offset.toLong(), length.toLong()) }
    // The Hub target the background uploader reads (no secret in it): written after enrollment and each pin refresh, cleared on disconnect.
    AsyncFunction("setCaptureUploadTarget") { json: String -> UploaderTarget.write(context, json) }
    AsyncFunction("clearCaptureUploadTarget") { UploaderTarget.clear(context) }
    // The capture upload job (Milestone 903, PD-186): ONE WorkManager job, never both it and the foreground drain on the queue. `scheduleCaptureUpload` replaces waiting work with an immediate run
    // (or nudges a running worker); `captureUploadStatus` says whether the job is running or waiting and what the last run did; the foreground drain takes the queue with `begin...`/`end...`.
    AsyncFunction("scheduleCaptureUpload") { CaptureUploadScheduler.schedule(context) }
    AsyncFunction("cancelCaptureUpload") { CaptureUploadScheduler.cancel(context) }
    AsyncFunction("captureUploadStatus") { CaptureUploadScheduler.status(context) }
    AsyncFunction("beginCaptureForegroundUpload") { CaptureUploadScheduler.beginForeground() }
    AsyncFunction("endCaptureForegroundUpload") { CaptureUploadScheduler.endForeground() }
    AsyncFunction("openSocket") { id: String, origin: String, pins: List<String>, token: String, publicCaDomain: String? -> transport.open(id, origin, pins, token, publicCaDomain) }
    AsyncFunction("sendSocket") { id: String, text: String -> transport.send(id, text) }
    AsyncFunction("closeSocket") { id: String -> transport.close(id) }
    OnDestroy { transport.closeAll() }
  }
}
