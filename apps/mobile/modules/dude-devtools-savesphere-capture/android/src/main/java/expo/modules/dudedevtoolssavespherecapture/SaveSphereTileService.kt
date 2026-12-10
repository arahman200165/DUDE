package expo.modules.dudedevtoolssavespherecapture

import android.app.PendingIntent
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.service.quicksettings.Tile
import android.service.quicksettings.TileService

/**
 * The "Capture to SaveSphere" Quick Settings tile (32-SS3, Milestone 903, PD-186), protected by `BIND_QUICK_SETTINGS_TILE` in the manifest. One tap opens the capture route in note mode through the
 * trampoline [SaveSphereLaunchActivity] (never MainActivity directly), from a cold start too. API 34+ requires the `PendingIntent` overload of `startActivityAndCollapse`; below it the `Intent`
 * overload is used. The tile is a button, not a toggle (always inactive), and its subtitle is the "N waiting" count, read from directory names only.
 */
class SaveSphereTileService : TileService() {
  override fun onStartListening() {
    val tile = qsTile ?: return
    tile.state = Tile.STATE_INACTIVE
    tile.label = getString(R.string.savesphere_tile_label)
    val waiting = WaitingLabels.current(applicationContext)
    tile.subtitle = if (waiting.none) null else WaitingLabels.text(applicationContext, waiting)
    tile.updateTile()
  }

  override fun onClick() {
    unlockAndRun {
      val intent = Intent(this, SaveSphereLaunchActivity::class.java).setData(Uri.parse(CaptureLaunchLinks.link(CaptureLaunchMode.NOTE))).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
      if (Build.VERSION.SDK_INT >= 34) {
        startActivityAndCollapse(PendingIntent.getActivity(this, 0, intent, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT))
      } else {
        @Suppress("DEPRECATION") startActivityAndCollapse(intent)
      }
    }
  }
}
