package expo.modules.dudedevtoolsscanner

import android.app.Activity
import android.content.Intent
import android.net.Uri
import com.google.android.gms.common.GoogleApiAvailability
import com.google.mlkit.vision.documentscanner.GmsDocumentScannerOptions
import com.google.mlkit.vision.documentscanner.GmsDocumentScanning
import com.google.mlkit.vision.documentscanner.GmsDocumentScanningResult
import expo.modules.kotlin.Promise
import expo.modules.kotlin.exception.Exceptions
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.io.File
import java.util.UUID

/**
 * The Android document scanner (32-SS4, Milestone 981, PD-228): a wrapper around the ML Kit document scanner of Google Play services. The scan runs in Google's own activity, so this module asks for no
 * camera use and no permission, and it reports `unavailable` (never an exception) where Play services are missing, disabled or too old.
 *
 * `scan` returns JPEG pages and one PDF as paths of private copies in `filesDir/savesphere-scan/<scanId>/`: the result URIs are copied at once with a byte ceiling (`ScanCopier`) and are never kept,
 * logged or returned. The copies stay until `discardScan`: the JavaScript side calls it after the PDF is in the capture queue or the pages are attached (it lists and sweeps the directory itself). Gallery import is off.
 */
class DudeDevToolsScannerModule : Module() {
  private val context get() = appContext.reactContext ?: throw Exceptions.ReactContextLost()
  @Volatile private var pending: Promise? = null
  private var pendingLimit = ScanModel.DEFAULT_PAGES

  private fun playServicesStatus(): Int = try { GoogleApiAvailability.getInstance().isGooglePlayServicesAvailable(context) } catch (_: Throwable) { -1 }

  override fun definition() = ModuleDefinition {
    Name("DudeDevToolsScanner")

    /** Whether a scan can start here; `reason` is a stable word when it cannot. Never throws. */
    AsyncFunction("availability") {
      val reason = ScanModel.unavailableReason(playServicesStatus(), null)
      mapOf("available" to (reason == null), "reason" to reason)
    }

    /** Starts Google's scanner. Resolves `{status, reason?, scanId?, pages, pdf?}`; the status is `ok`, `cancelled`, `unavailable` or `failed`, and a failure is never a rejection. */
    AsyncFunction("scan") { pageLimit: Int?, promise: Promise ->
      val activity = appContext.currentActivity
      val reason = ScanModel.unavailableReason(playServicesStatus(), null)
      if (activity == null) { promise.resolve(answer(ScanModel.STATUS_UNAVAILABLE, "no-activity")); return@AsyncFunction }
      if (reason != null) { promise.resolve(answer(ScanModel.STATUS_UNAVAILABLE, reason)); return@AsyncFunction }
      if (pending != null) { promise.resolve(answer(ScanModel.STATUS_FAILED, ScanModel.REASON_BUSY)); return@AsyncFunction }
      try {
        pendingLimit = ScanModel.pageLimit(pageLimit)
        val options = GmsDocumentScannerOptions.Builder()
          .setGalleryImportAllowed(false)
          .setPageLimit(pendingLimit)
          .setResultFormats(GmsDocumentScannerOptions.RESULT_FORMAT_JPEG, GmsDocumentScannerOptions.RESULT_FORMAT_PDF)
          .setScannerMode(GmsDocumentScannerOptions.SCANNER_MODE_FULL)
          .build()
        pending = promise
        GmsDocumentScanning.getClient(options).getStartScanIntent(activity)
          .addOnSuccessListener { sender ->
            try { activity.startIntentSenderForResult(sender, REQUEST, null, 0, 0, 0) }
            catch (e: Throwable) { finish(answer(ScanModel.STATUS_UNAVAILABLE, ScanModel.unavailableReason(null, e))) }
          }
          .addOnFailureListener { e -> finish(answer(ScanModel.STATUS_UNAVAILABLE, ScanModel.unavailableReason(null, e))) }
      } catch (e: Throwable) {
        finish(answer(ScanModel.STATUS_UNAVAILABLE, ScanModel.unavailableReason(null, e)))
      }
    }

    /** Deletes the private copies of one scan. Only a valid scan ID names a directory; anything else is ignored. */
    AsyncFunction("discardScan") { scanId: String ->
      val directory = ScanModel.scanDirectory(context.filesDir, scanId)
      if (directory != null && directory.exists() && ScanModel.isScanDirectory(context.filesDir, directory)) directory.deleteRecursively()
      true
    }

    OnActivityResult { _, payload ->
      if (payload.requestCode != REQUEST) return@OnActivityResult
      val status = ScanModel.statusOfResultCode(payload.resultCode)
      if (status != ScanModel.STATUS_OK) { finish(answer(ScanModel.STATUS_CANCELLED)); return@OnActivityResult }
      val result = try { GmsDocumentScanningResult.fromActivityResultIntent(payload.data as Intent?) } catch (_: Throwable) { null }
      if (result == null) { finish(answer(ScanModel.STATUS_FAILED, ScanModel.REASON_NO_RESULT)); return@OnActivityResult }
      val pages = result.pages?.map { it.imageUri }?.take(pendingLimit) ?: emptyList()
      val pdf = result.pdf?.uri
      // The copies can be tens of megabytes: never on the main thread.
      Thread { finish(copyAll(pages, pdf)) }.start()
    }
  }

  private fun answer(status: String, reason: String? = null): Map<String, Any?> = mapOf("status" to status, "reason" to reason, "scanId" to null, "pages" to emptyList<String>(), "pdf" to null)

  /** Copies every result into a fresh private scan directory. All or nothing: one failure deletes the whole directory and reports why. */
  private fun copyAll(pages: List<Uri>, pdf: Uri?): Map<String, Any?> {
    if (pages.isEmpty() && pdf == null) return answer(ScanModel.STATUS_FAILED, ScanModel.REASON_NO_RESULT)
    val scanId = UUID.randomUUID().toString().replace("-", "")
    val directory = ScanModel.scanDirectory(context.filesDir, scanId) ?: return answer(ScanModel.STATUS_FAILED, ScanModel.REASON_COPY_FAILED)
    try {
      if (!directory.mkdirs()) return answer(ScanModel.STATUS_FAILED, ScanModel.REASON_COPY_FAILED)
      var copied = 0L
      val pagePaths = ArrayList<String>()
      var pdfPath: String? = null
      fun copyOne(uri: Uri, name: String, isPdf: Boolean): String? {
        val destination = File(directory, name)
        val outcome = try { ScanCopier.copy(context.contentResolver.openInputStream(uri), destination, ScanModel.copyBudget(isPdf, copied)) } catch (_: Throwable) { ScanCopier.Outcome.Failed }
        return when (outcome) {
          is ScanCopier.Outcome.Copied -> { copied += outcome.bytes; destination.absolutePath }
          ScanCopier.Outcome.TooLarge -> { failure = ScanModel.REASON_TOO_LARGE; null }
          ScanCopier.Outcome.Failed -> { failure = ScanModel.REASON_COPY_FAILED; null }
        }
      }
      failure = null
      for ((index, uri) in pages.withIndex()) pagePaths.add(copyOne(uri, ScanModel.pageFileName(index), false) ?: return refused(directory))
      if (pdf != null) pdfPath = copyOne(pdf, ScanModel.PDF_FILE, true) ?: return refused(directory)
      return mapOf("status" to ScanModel.STATUS_OK, "reason" to null, "scanId" to scanId, "pages" to pagePaths, "pdf" to pdfPath)
    } catch (_: Throwable) {
      directory.deleteRecursively()
      return answer(ScanModel.STATUS_FAILED, ScanModel.REASON_COPY_FAILED)
    }
  }

  @Volatile private var failure: String? = null

  private fun refused(directory: File): Map<String, Any?> {
    directory.deleteRecursively()
    return answer(ScanModel.STATUS_FAILED, failure ?: ScanModel.REASON_COPY_FAILED)
  }

  private fun finish(value: Map<String, Any?>) { val promise = pending; pending = null; promise?.resolve(value) }

  private companion object { const val REQUEST = 0x5C41 }
}
