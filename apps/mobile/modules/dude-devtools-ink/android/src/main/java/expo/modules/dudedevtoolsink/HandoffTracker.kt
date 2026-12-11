package expo.modules.dudedevtoolsink

/** How long the wet copy stays after the page acknowledged and the library finished the stroke: the dry paint is on screen by then. The Milestone 963 start value, tuned on the S25 Ultra. */
const val WET_REMOVAL_DELAY_MS: Long = 33L

/** What the view must do to its `InProgressStrokesView` after a transition. [H] is the library's stroke handle. */
sealed interface HandoffEffect<H> {
  /** The pen is still down and JavaScript cancelled: `cancelStroke(handle)`. */
  class CancelInProgress<H>(val strokeId: String, val handle: H) : HandoffEffect<H>
  /** `removeFinishedStrokes` now. */
  class RemoveNow<H>(val strokeId: String, val handle: H) : HandoffEffect<H>
  /** Post [removalDue] for [strokeId] after [delayMs]. */
  class RemoveAfter<H>(val strokeId: String, val handle: H, val delayMs: Long) : HandoffEffect<H>
}

/**
 * The wet-to-dry handoff (PD-222, Milestone 963 rules). A stroke is `DRAWING` until the pen lifts, then waits for BOTH the library's finished callback and JavaScript's acknowledgement (the page
 * acks after two animation frames); only then is the wet copy removed, after a short delay. A cancel removes it at once (or as soon as the library has finished it). Several strokes can be in flight: the
 * editor keeps accepting strokes during a handoff. Plain Kotlin and generic over the handle so the JVM tests need no library.
 */
class HandoffTracker<H : Any>(private val removalDelayMs: Long = WET_REMOVAL_DELAY_MS) {
  private enum class State { DRAWING, LIFTED, REMOVING }

  private class Entry<H>(val handle: H) {
    var state = State.DRAWING
    var libraryFinished = false
    var acked = false
    var cancelled = false
  }

  private val entries = LinkedHashMap<String, Entry<H>>()

  /** Strokes still tracked (drawing, lifted or waiting for the delayed removal). */
  val size: Int get() = entries.size

  fun contains(strokeId: String): Boolean = entries.containsKey(strokeId)

  fun started(strokeId: String, handle: H) {
    entries[strokeId] = Entry(handle)
  }

  /** The pen lifted and `finishStroke` was called. */
  fun lifted(strokeId: String) {
    val e = entries[strokeId] ?: return
    if (e.state == State.DRAWING) e.state = State.LIFTED
  }

  /** The library's `onStrokesFinished`. Handles we do not track are ignored. */
  fun libraryFinished(handles: Collection<H>): List<HandoffEffect<H>> {
    val out = ArrayList<HandoffEffect<H>>()
    for ((id, e) in entries.entries.toList()) {
      if (!handles.contains(e.handle)) continue
      e.libraryFinished = true
      settle(id, e, out)
    }
    return out
  }

  /** JavaScript painted the dry stroke. Unknown, repeated and early (pen still down) acknowledgements do nothing. */
  fun ack(strokeId: String): List<HandoffEffect<H>> {
    val e = entries[strokeId] ?: return emptyList()
    if (e.state != State.LIFTED || e.acked) return emptyList()
    e.acked = true
    val out = ArrayList<HandoffEffect<H>>()
    settle(strokeId, e, out)
    return out
  }

  /** JavaScript dropped the stroke (or the view did: palm, gesture, a failed library call). */
  fun cancel(strokeId: String): List<HandoffEffect<H>> {
    val e = entries[strokeId] ?: return emptyList()
    return when (e.state) {
      State.DRAWING -> { entries.remove(strokeId); listOf(HandoffEffect.CancelInProgress(strokeId, e.handle)) }
      State.REMOVING -> { entries.remove(strokeId); listOf(HandoffEffect.RemoveNow(strokeId, e.handle)) }
      State.LIFTED -> if (e.libraryFinished) { entries.remove(strokeId); listOf(HandoffEffect.RemoveNow(strokeId, e.handle)) } else { e.cancelled = true; emptyList() }
    }
  }

  /** The delayed removal came due: the handle to remove, or null when the stroke was cancelled or removed meanwhile. */
  fun removalDue(strokeId: String): HandoffEffect<H>? {
    val e = entries[strokeId] ?: return null
    if (e.state != State.REMOVING) return null
    entries.remove(strokeId)
    return HandoffEffect.RemoveNow(strokeId, e.handle)
  }

  /** Every tracked stroke goes (the view is destroyed): drawing ones are cancelled, the rest removed. */
  fun clear(): List<HandoffEffect<H>> {
    val out = entries.map { (id, e) -> if (e.state == State.DRAWING) HandoffEffect.CancelInProgress(id, e.handle) else HandoffEffect.RemoveNow(id, e.handle) }
    entries.clear()
    return out
  }

  private fun settle(id: String, e: Entry<H>, out: MutableList<HandoffEffect<H>>) {
    if (e.state != State.LIFTED || !e.libraryFinished) return
    if (e.cancelled) { entries.remove(id); out.add(HandoffEffect.RemoveNow(id, e.handle)); return }
    if (!e.acked) return
    e.state = State.REMOVING
    out.add(if (removalDelayMs > 0L) HandoffEffect.RemoveAfter(id, e.handle, removalDelayMs) else HandoffEffect.RemoveNow(id, e.handle).also { entries.remove(id) })
  }
}
