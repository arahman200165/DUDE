package expo.modules.dudedevtoolssavespherecapture

import android.content.Context
import java.io.File

/** The words for a [WaitingCount.Display], from resources (so they translate and a screen reader reads a sentence, not a number). Shared by the widget and the tile. */
internal object WaitingLabels {
  fun text(context: Context, display: WaitingCount.Display): String = when {
    display.overflow -> context.getString(R.string.savesphere_waiting_overflow, display.shown)
    display.none -> context.getString(R.string.savesphere_waiting_none)
    else -> context.resources.getQuantityString(R.plurals.savesphere_waiting, display.shown, display.shown)
  }

  /** Counts the queue of this app. A queue that cannot be listed is shown as nothing waiting: a courtesy display must never crash a widget or a tile. */
  fun current(context: Context): WaitingCount.Display =
    WaitingCount.display(try { WaitingCount.of(File(context.filesDir, CaptureFormat.DIRECTORY)) } catch (_: Exception) { 0 })
}
