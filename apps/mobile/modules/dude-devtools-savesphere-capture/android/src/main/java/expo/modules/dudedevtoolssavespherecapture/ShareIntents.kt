package expo.modules.dudedevtoolssavespherecapture

import android.content.ContentResolver
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.OpenableColumns
import java.io.InputStream

/** A `content:` URI behind a share, read through the temporary grant that came with the intent (no storage or media permission). */
internal class ResolverSource(private val resolver: ContentResolver, private val uri: Uri) : IntakeSource {
  private class Described(val name: String?, val size: Long)

  private val described: Described by lazy {
    var name: String? = null
    var size = -1L
    try {
      resolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE), null, null, null)?.use { cursor ->
        if (cursor.moveToFirst()) {
          val nameIndex = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME)
          val sizeIndex = cursor.getColumnIndex(OpenableColumns.SIZE)
          if (nameIndex >= 0 && !cursor.isNull(nameIndex)) name = cursor.getString(nameIndex)
          if (sizeIndex >= 0 && !cursor.isNull(sizeIndex)) size = cursor.getLong(sizeIndex)
        }
      }
    } catch (_: Exception) { /* name and size stay unknown: the copy itself still works and is the real test */ }
    Described(name ?: uri.lastPathSegment, size)
  }

  override val name: String? get() = described.name
  override val declaredSize: Long get() = described.size
  override val mime: String? by lazy { try { resolver.getType(uri) } catch (_: Exception) { null } }
  override fun open(): InputStream? = resolver.openInputStream(uri)
}

/** Turns an `ACTION_SEND` / `ACTION_SEND_MULTIPLE` intent into an [IntakeRequest]. Anything a hostile sender can put in an extra is read defensively; nothing is logged. */
internal object ShareIntents {
  fun isShare(intent: Intent?): Boolean = intent?.action == Intent.ACTION_SEND || intent?.action == Intent.ACTION_SEND_MULTIPLE

  /** Only `content:` URIs are copied; `file:` and every other scheme is refused (a sender's own private path is not ours to read). At most one more than a capture may hold. */
  @Suppress("DEPRECATION")
  fun streamUris(intent: Intent): List<Uri> {
    val found = LinkedHashSet<Uri>()
    try {
      if (intent.action == Intent.ACTION_SEND_MULTIPLE) {
        val list = if (Build.VERSION.SDK_INT >= 33) intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM, Uri::class.java) else intent.getParcelableArrayListExtra<Uri>(Intent.EXTRA_STREAM)
        list?.filterNotNull()?.let(found::addAll)
      } else {
        val one = if (Build.VERSION.SDK_INT >= 33) intent.getParcelableExtra(Intent.EXTRA_STREAM, Uri::class.java) else intent.getParcelableExtra(Intent.EXTRA_STREAM) as? Uri
        if (one != null) found.add(one)
      }
    } catch (_: Exception) { /* a wrong extra type is no stream */ }
    val clip = intent.clipData
    if (clip != null) for (i in 0 until clip.itemCount) clip.getItemAt(i).uri?.let(found::add)
    return found.filter { it.scheme == ContentResolver.SCHEME_CONTENT }.take(CaptureFormat.FILES_MAX + 1)
  }

  fun request(context: Context, intent: Intent): IntakeRequest {
    val text = try { intent.getCharSequenceExtra(Intent.EXTRA_TEXT)?.toString() } catch (_: Exception) { null }
    val subject = try { intent.getStringExtra(Intent.EXTRA_SUBJECT) } catch (_: Exception) { null }
    val resolver = context.contentResolver
    return IntakeRequest(text, subject, streamUris(intent).map { ResolverSource(resolver, it) }, intent.type)
  }
}
