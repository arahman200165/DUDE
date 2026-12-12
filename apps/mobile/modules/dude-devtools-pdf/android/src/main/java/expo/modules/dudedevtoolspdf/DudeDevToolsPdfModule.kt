package expo.modules.dudedevtoolspdf

import android.view.View
import android.webkit.WebView
import android.view.ViewGroup
import expo.modules.kotlin.exception.CodedException
import expo.modules.kotlin.exception.Exceptions
import expo.modules.kotlin.functions.Queues
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.io.File

/**
 * Byte delivery for the locked PDF WebView (32-SS4, Milestone 979, PD-225). It wraps the React Native WebView's `WebViewClient` (found by the `nativeID` the screen set) so ONE synthetic URL answers
 * with ranges of ONE private file and every other http or https request is refused 403. It never serves `file:` or `content:`, reads no other path and has no network client.
 */
class DudeDevToolsPdfModule : Module() {
  private val context get() = appContext.reactContext ?: throw Exceptions.ReactContextLost()

  /** Only a regular file inside the app's private files directory is ever served. */
  private fun privateFile(path: String): File {
    val file = File(path)
    if (!PrivatePath.isInside(context.filesDir, file)) throw CodedException("ERR_PDF_PATH", "Not a private file.", null)
    return file.canonicalFile
  }

  /** The view whose React `nativeID` is `nativeId` (the tag React Native sets on it), below `view`; null when there is none. Only that view is ever returned, never "some WebView". */
  private fun findByNativeId(view: View, tagId: Int, nativeId: String): View? {
    if (view.getTag(tagId) == nativeId) return view
    if (view is ViewGroup) for (i in 0 until view.childCount) findByNativeId(view.getChildAt(i), tagId, nativeId)?.let { return it }
    return null
  }

  private fun webViewOf(nativeId: String): WebView {
    val root: View = appContext.currentActivity?.window?.decorView ?: throw CodedException("ERR_NO_WEBVIEW", "No screen", null)
    // React Native's `view_tag_native_id` resource lives in the merged resources of the app, not in this library's R class.
    val tagId = context.resources.getIdentifier("view_tag_native_id", "id", context.packageName)
    if (tagId == 0) throw CodedException("ERR_NO_WEBVIEW", "No native ID tag", null)
    return findByNativeId(root, tagId, nativeId) as? WebView ?: throw CodedException("ERR_NO_WEBVIEW", "No WebView with that native ID", null)
  }

  override fun definition() = ModuleDefinition {
    Name("DudeDevToolsPdf")

    /** The size of the private file, which the page needs as the document length (`PDFDataRangeTransport`). */
    AsyncFunction("fileSize") { path: String -> privateFile(path).length().toDouble() }

    /** Wraps the WebView's client; calling it again for the same WebView replaces the served file. */
    AsyncFunction("attachBlobServer") { nativeId: String, path: String ->
      val file = privateFile(path)
      val view = webViewOf(nativeId)
      val current = view.webViewClient
      view.webViewClient = BlobClient(if (current is BlobClient) current.original else current, BlobServer(file))
      true
    }.runOnQueue(Queues.MAIN)

    /** Gives the original client back; the served file is no longer reachable. */
    AsyncFunction("detachBlobServer") { nativeId: String ->
      val view = try { webViewOf(nativeId) } catch (_: CodedException) { null }
      val current = view?.webViewClient
      if (view != null && current is BlobClient) view.webViewClient = current.original
      true
    }.runOnQueue(Queues.MAIN)
  }
}
