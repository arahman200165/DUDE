package expo.modules.dudedevtoolshub

import android.content.Context
import java.io.File
import java.io.IOException

/** The one queue directory of the SaveSphere capture path (PD-186): `filesDir/savesphere-capture/<key>/`. */
internal const val CAPTURE_DIRECTORY = "savesphere-capture"

/** The private copies of a document scan (32-SS4, Milestone 981, PD-228): `filesDir/savesphere-scan/<scanId>/`, written by `dude-devtools-scanner` (the same name as its `ScanModel.SCAN_DIRECTORY`). */
internal const val SCAN_DIRECTORY = "savesphere-scan"

/** The folders a file range may come from: the capture queue, the scan copies and the app cache (never the rest of the app's data, never shared storage). */
internal fun privateFileRoots(context: Context): List<File> = listOf(File(context.filesDir, CAPTURE_DIRECTORY), File(context.filesDir, SCAN_DIRECTORY), context.cacheDir)

/**
 * A file range crosses the bridge as a path, never as bytes, so the path is the whole attack surface (32-SS3, Milestone 902, PD-186). It is resolved to its REAL path (`..` segments and
 * symbolic links are followed; `toRealPath` also does it on every platform, which `File.canonicalFile` does not for links on Windows) and must then be a regular file strictly inside
 * one of [roots]. An empty path, a directory, a missing file and a file that a link makes reach outside are all refused with the same message, which names no path.
 * Plain JVM: no Android class is needed, so `FileRangeTest` runs it directly.
 */
internal fun resolvePrivateFile(path: String, roots: List<File>): File {
  val refused = IllegalArgumentException("File outside the capture queue")
  if (path.isEmpty() || path.length > 4096 || path.contains('\u0000')) throw refused
  val file = try { File(path).toPath().toRealPath().toFile() } catch (_: IOException) { throw refused } catch (_: java.nio.file.InvalidPathException) { throw refused }
  val realRoots = roots.mapNotNull { try { it.toPath().toRealPath().toFile() } catch (_: IOException) { null } }
  if (!file.isFile || realRoots.none { file.path.startsWith(it.path + File.separator) }) throw refused
  return file
}
