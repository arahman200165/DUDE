package expo.modules.dudedevtoolssavespherecapture

import android.app.PendingIntent
import android.appwidget.AppWidgetManager
import android.appwidget.AppWidgetProvider
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.widget.RemoteViews
import expo.modules.dudedevtoolshub.CaptureQueueEvents

/**
 * The SaveSphere home-screen widget (32-SS3, Milestone 903, PD-186): Note, Link and Photo/files buttons and a "N waiting" count. Declared in this module's manifest with `exported="false"`
 * (the spike proved that the system still binds and updates it). It refreshes on the system's update, when the widget is added, and on the payload-free [CaptureQueueEvents.ACTION] broadcast
 * that the upload job, the share intake and the app send when the queue changes; each refresh only recounts directories ([WaitingCount]), so the widget never shows or reads content.
 *
 * Every button is an immutable `PendingIntent` to the non-exported trampoline [SaveSphereLaunchActivity], never to MainActivity: after an OS kill that keeps the task a direct launch loses the new link.
 * A force-stopped app has a dead widget until it is opened once (Android cancels its PendingIntents); that is a documented limitation.
 */
class SaveSphereWidgetProvider : AppWidgetProvider() {
  override fun onUpdate(context: Context, manager: AppWidgetManager, appWidgetIds: IntArray) {
    val views = views(context)
    appWidgetIds.forEach { manager.updateAppWidget(it, views) }
  }

  override fun onReceive(context: Context, intent: Intent) {
    if (intent.action == CaptureQueueEvents.ACTION) refreshAll(context) else super.onReceive(context, intent)
  }

  companion object {
    private fun open(context: Context, mode: CaptureLaunchMode): PendingIntent {
      val intent = Intent(context, SaveSphereLaunchActivity::class.java).setData(Uri.parse(CaptureLaunchLinks.link(mode)))
      return PendingIntent.getActivity(context, mode.ordinal, intent, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
    }

    fun views(context: Context): RemoteViews = RemoteViews(context.packageName, R.layout.savesphere_widget).apply {
      setOnClickPendingIntent(R.id.savesphere_note, open(context, CaptureLaunchMode.NOTE))
      setOnClickPendingIntent(R.id.savesphere_link, open(context, CaptureLaunchMode.LINK))
      setOnClickPendingIntent(R.id.savesphere_photo, open(context, CaptureLaunchMode.PHOTO))
      val waiting = WaitingLabels.text(context, WaitingLabels.current(context))
      setTextViewText(R.id.savesphere_waiting, waiting)
      setContentDescription(R.id.savesphere_waiting, waiting)
      setOnClickPendingIntent(R.id.savesphere_waiting, open(context, CaptureLaunchMode.OPEN))
    }

    /** Redraws every placed widget; a no-op when none is placed. */
    @JvmStatic fun refreshAll(context: Context) {
      try {
        val manager = AppWidgetManager.getInstance(context)
        val ids = manager.getAppWidgetIds(ComponentName(context, SaveSphereWidgetProvider::class.java))
        if (ids.isEmpty()) return
        val views = views(context)
        ids.forEach { manager.updateAppWidget(it, views) }
      } catch (_: Exception) { /* a widget that is not redrawn is retried at the next change */ }
    }
  }
}
