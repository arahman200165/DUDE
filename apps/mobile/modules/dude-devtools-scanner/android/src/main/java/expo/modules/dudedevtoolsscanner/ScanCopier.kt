package expo.modules.dudedevtoolsscanner

import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.io.InputStream

/**
 * Copies one result of the scanner into the app's private files directory with a byte ceiling (32-SS4, Milestone 981). The bytes go through a 64 KiB buffer, never into memory whole and never to
 * JavaScript. A copy that passes its ceiling or fails half way leaves nothing behind: it is written to `<name>.partial` and renamed only when complete.
 * Plain JVM (`java.io` only) so the unit tests run it directly.
 */
object ScanCopier {
  sealed class Outcome {
    data class Copied(val bytes: Long) : Outcome()
    object TooLarge : Outcome()
    object Failed : Outcome()
  }

  fun copy(input: InputStream?, destination: File, maxBytes: Long): Outcome {
    if (input == null) return Outcome.Failed
    val partial = File(destination.parentFile, destination.name + ".partial")
    val outcome: Outcome = try {
      input.use { source -> FileOutputStream(partial).use { target -> pump(source, target, maxBytes) } }
    } catch (_: IOException) {
      Outcome.Failed
    } catch (_: SecurityException) {
      Outcome.Failed
    }
    // The partial file is closed here (an open file cannot be deleted on every platform the unit tests run on).
    if (outcome !is Outcome.Copied) { partial.delete(); return outcome }
    if (!partial.renameTo(destination)) { partial.delete(); return Outcome.Failed }
    return outcome
  }

  private fun pump(source: InputStream, target: FileOutputStream, maxBytes: Long): Outcome {
    val buffer = ByteArray(64 * 1024)
    var total = 0L
    while (true) {
      val read = source.read(buffer)
      if (read < 0) break
      total += read
      if (total > maxBytes) return Outcome.TooLarge
      target.write(buffer, 0, read)
    }
    if (total == 0L) return Outcome.Failed
    target.flush()
    target.fd.sync()
    return Outcome.Copied(total)
  }
}
