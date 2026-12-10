package expo.modules.dudedevtoolshub

import android.content.Context
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.nio.file.Files
import java.nio.file.StandardCopyOption

/**
 * What a background (no JavaScript) uploader needs to reach and authenticate to the Hub: `noBackupFilesDir/dude-uploader/target.json`, written by JavaScript after enrollment
 * and rewritten after every pin or authority change, cleared on disconnect (32-SS3, Milestone 902, PD-186 "The target file"). It holds NO secret: the Hub URL, the pins (public
 * certificate hashes), the public-CA domain, the device and Hub instance ids, the authority epoch and the opaque Keystore reference of the signing key. The signing key itself,
 * and every token, stay where they were. [parse] is plain JVM (`UploaderTargetTest`); the worker that reads it is Milestone 903.
 */
internal class UploaderTarget(
  val hubUrl: String, val pins: List<String>, val publicCaDomain: String?, val deviceId: String, val hubInstanceId: String, val authorityEpoch: Long, val keyRef: String,
) {
  companion object {
    const val DIRECTORY = "dude-uploader"
    const val FILE = "target.json"
    const val MAX_BYTES = 16 * 1024
    private val KEY_REF = Regex("^[A-Za-z0-9_-]{43}\\.[0-9a-f-]{36}$")

    private fun file(context: Context) = File(File(context.noBackupFilesDir, DIRECTORY).apply { mkdirs() }, FILE)

    /** Strict: a malformed, oversized or inconsistent target is refused whole, so the worker never reads a half-valid one. */
    fun parse(text: String): UploaderTarget {
      require(text.toByteArray(Charsets.UTF_8).size <= MAX_BYTES) { "Invalid uploader target" }
      val json = JSONObject(text)
      require(json.optInt("version", 1) == 1) { "Invalid uploader target" }
      val pins = json.getJSONArray("pins").let { array -> (0 until array.length()).map { array.getString(it) } }
      val domain = if (json.isNull("publicCaDomain")) null else json.getString("publicCaDomain")
      val target = UploaderTarget(json.getString("hubUrl"), pins, domain, json.getString("deviceId"), json.getString("hubInstanceId"), json.getLong("authorityEpoch"), json.getString("keyRef"))
      require(uuidPattern.matches(target.deviceId) && uuidPattern.matches(target.hubInstanceId) && KEY_REF.matches(target.keyRef) && target.authorityEpoch >= 0) { "Invalid uploader target" }
      require(target.hubUrl.startsWith("https://")) { "HTTPS Hub origin required" }
      // The trust mode is the one the pins and the domain say; a stated mode that disagrees is a corrupt file.
      val mode = if (json.has("trustMode")) json.getString("trustMode") else if (domain == null) "pinned" else "public-ca"
      require(mode == if (domain == null) "pinned" else "public-ca") { "Invalid uploader target" }
      HubTrust.of(pins, domain)
      if (domain == null) PinTrustManager(pins.toSet()) else require(pins.isEmpty()) { "Invalid uploader target" }
      return target
    }

    fun read(context: Context): UploaderTarget? = try { file(context).takeIf { it.isFile }?.let { parse(it.readText()) } } catch (_: Exception) { null }
    /** Validates [text] first (nothing invalid ever reaches the disk) and replaces the file atomically. */
    fun write(context: Context, text: String) { parse(text); writeAtomically(file(context), text) }
    fun clear(context: Context) { file(context).delete() }
  }
}

/** Temp file, fsync, atomic rename in the same directory: a reader sees the old file or the whole new one, never a torn one. */
internal fun writeAtomically(target: File, content: String) {
  val temp = File(target.parentFile, target.name + ".tmp")
  FileOutputStream(temp).use { it.write(content.toByteArray(Charsets.UTF_8)); it.fd.sync() }
  Files.move(temp.toPath(), target.toPath(), StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING)
}
