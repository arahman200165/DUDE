package expo.modules.dudedevtoolssavespherecapture

import java.io.File

/**
 * The "N waiting" number of the widget and the tile (32-SS3, Milestone 903, PD-186): the count of COMPLETE captures in the file queue (`savesphere-capture/<key>/` with an `envelope.json` and
 * no `.partial` marker). It reads directory names and two file-existence checks, never a file's content, so it shows a number and nothing else: no title, no text, no name. A capture that
 * failed or waits for its retry is still in the queue and still counted, because it still needs the owner or the network. No Android class: plain-JVM unit tests run all of it.
 */
object WaitingCount {
  /** More than this is shown as "99+": the widget is small and the exact number of a large backlog is not the point. */
  const val DISPLAY_MAX = 99

  fun of(queueRoot: File): Int {
    val directories = queueRoot.listFiles { entry -> entry.isDirectory && CaptureFormat.isKey(entry.name) } ?: return 0
    return directories.count { File(it, CaptureFormat.ENVELOPE).isFile && !File(it, CaptureFormat.PARTIAL).exists() }
  }

  /** What to show for [count]: the number to print (at most [DISPLAY_MAX]) and whether it is "99+". A negative count is none. */
  data class Display(val shown: Int, val overflow: Boolean) {
    val none: Boolean get() = shown == 0 && !overflow
  }

  fun display(count: Int): Display = when {
    count <= 0 -> Display(0, false)
    count > DISPLAY_MAX -> Display(DISPLAY_MAX, true)
    else -> Display(count, false)
  }
}
