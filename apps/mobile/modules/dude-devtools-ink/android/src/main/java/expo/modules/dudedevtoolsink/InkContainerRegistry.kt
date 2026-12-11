package expo.modules.dudedevtoolsink

import java.util.Collections
import java.util.WeakHashMap

/** The live containers, so the module's `ack` and `cancel` functions reach the one that owns a stroke (stroke ids are random UUIDs, so at most one does). Main thread only. */
object InkContainerRegistry {
  private val views: MutableSet<DudeInkContainerView> = Collections.newSetFromMap(WeakHashMap())

  fun register(view: DudeInkContainerView) { views.add(view) }
  fun unregister(view: DudeInkContainerView) { views.remove(view) }
  fun ack(strokeId: String) { views.toList().firstOrNull { it.owns(strokeId) }?.ack(strokeId) }
  fun cancel(strokeId: String) { views.toList().firstOrNull { it.owns(strokeId) }?.cancel(strokeId) }
}
