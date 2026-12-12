package expo.modules.dudedevtoolspdf

import java.io.File

/** Only a regular file inside the app's private files directory is ever served (32-SS4, Milestone 979). Plain Kotlin so it is unit tested on the JVM. */
object PrivatePath {
  /** True when `file` resolves (symlinks and `..` included) to a regular file strictly below `root`. */
  fun isInside(root: File, file: File): Boolean {
    val canonicalRoot = try { root.canonicalFile } catch (_: java.io.IOException) { return false }
    val canonical = try { file.canonicalFile } catch (_: java.io.IOException) { return false }
    return canonical.path.startsWith(canonicalRoot.path + File.separator) && canonical.isFile
  }
}
