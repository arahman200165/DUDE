package expo.modules.dudedevtoolsscanner

import java.io.File

/**
 * The pure, JVM-testable parts of the document scanner (32-SS4, Milestone 981, PD-228): the options the module accepts, the words it reports, the size ceilings of a scan and where its private
 * copies live. No Android class here, so `ScanModelTest` runs it directly.
 *
 * Every failure the module can have collapses into a few stable words the JavaScript side maps to its own copy: a status other than `ok` is never an exception to the caller, and no path, URI or
 * library message is ever part of an answer.
 */
object ScanModel {
  const val MIN_PAGES = 1
  const val MAX_PAGES = 20
  const val DEFAULT_PAGES = 10

  /** A scan's private copies live in `filesDir/savesphere-scan/<scanId>/` (a 32-hex-digit scan ID); nothing else is ever created, listed or deleted by this module. */
  const val SCAN_DIRECTORY = "savesphere-scan"
  const val PDF_FILE = "scan.pdf"

  /** PD-236: an image is at most 50 MiB; a PDF at most 64 MiB (the export ceiling); one scan at most 256 MiB in all. A copy past a ceiling is refused, never truncated. */
  const val MAX_PAGE_BYTES = 50L * 1024 * 1024
  const val MAX_PDF_BYTES = 64L * 1024 * 1024
  const val MAX_TOTAL_BYTES = 256L * 1024 * 1024

  /** Activity result codes (`Activity.RESULT_OK` is -1, `RESULT_CANCELED` is 0) written out so this file needs no Android class. */
  private const val RESULT_OK = -1

  const val STATUS_OK = "ok"
  const val STATUS_CANCELLED = "cancelled"
  const val STATUS_UNAVAILABLE = "unavailable"
  const val STATUS_FAILED = "failed"

  const val REASON_TOO_LARGE = "too-large"
  const val REASON_COPY_FAILED = "copy-failed"
  const val REASON_NO_RESULT = "no-result"
  const val REASON_BUSY = "busy"

  /** Clamp an owner-supplied page limit to 1..20; anything unusable becomes the default. */
  fun pageLimit(requested: Int?): Int = when {
    requested == null || requested < MIN_PAGES -> DEFAULT_PAGES
    requested > MAX_PAGES -> MAX_PAGES
    else -> requested
  }

  /**
   * Why a scan could not start, as a stable word, or null when it can. ANY Google Play services status other than SUCCESS (0) and ANY exception is "unavailable": a device without Play services,
   * with it disabled, too old or updating, a library that cannot load its module, a Play services call that throws. Never an exception to the caller.
   */
  fun unavailableReason(serviceStatus: Int?, error: Throwable?): String? = when {
    serviceStatus != null && serviceStatus != 0 -> "play-services-$serviceStatus" // ConnectionResult.SUCCESS == 0
    error != null && error.javaClass.simpleName.contains("MlKit") -> "mlkit-unavailable"
    error != null -> "scanner-failed"
    else -> null
  }

  /** The status of a finished scan activity: `ok` for RESULT_OK and `cancelled` for every other code (the back button, the close button, a system kill). */
  fun statusOfResultCode(resultCode: Int): String = if (resultCode == RESULT_OK) STATUS_OK else STATUS_CANCELLED

  /** A 32-character lower-case hexadecimal scan ID (a UUID without dashes). */
  private val SCAN_ID = Regex("^[0-9a-f]{32}$")
  fun isScanId(value: String?): Boolean = value != null && SCAN_ID.matches(value)

  /** The file name of page [index] (zero based): sortable, ASCII, no user data. */
  fun pageFileName(index: Int): String = "page-" + (index + 1).toString().padStart(3, '0') + ".jpg"

  /** The directory of one scan below [filesDir], or null for anything that is not a scan ID (so no path a caller made up is ever followed). */
  fun scanDirectory(filesDir: File, scanId: String?): File? = if (isScanId(scanId)) File(File(filesDir, SCAN_DIRECTORY), scanId!!) else null

  /** True when [directory] is a scan directory of this module directly below `filesDir/savesphere-scan` (canonical, so a link or `..` cannot point elsewhere). */
  fun isScanDirectory(filesDir: File, directory: File): Boolean {
    val root = try { File(filesDir, SCAN_DIRECTORY).canonicalFile } catch (_: java.io.IOException) { return false }
    val canonical = try { directory.canonicalFile } catch (_: java.io.IOException) { return false }
    return canonical.parentFile == root && isScanId(canonical.name)
  }

  /** The ceiling a copy of [kind] (`page` or `pdf`) may reach given the bytes already copied, or 0 when the scan has used its whole budget. */
  fun copyBudget(isPdf: Boolean, copiedSoFar: Long): Long {
    val own = if (isPdf) MAX_PDF_BYTES else MAX_PAGE_BYTES
    return minOf(own, MAX_TOTAL_BYTES - copiedSoFar).coerceAtLeast(0L)
  }
}
