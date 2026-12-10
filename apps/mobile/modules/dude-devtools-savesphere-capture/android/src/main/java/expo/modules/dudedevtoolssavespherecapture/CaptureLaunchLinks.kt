package expo.modules.dudedevtoolssavespherecapture

/**
 * The capture links of the home-screen widget and the Quick Settings tile (32-SS3, Milestone 903, PD-186). Each is `dude-devtools://savesphere/capture` with, at most, a fixed mode word: never a
 * name, a URL, a path or any content. They are built from this closed set and only ever handed to [SaveSphereLaunchActivity] (the trampoline), which stores them through
 * [LaunchRequests]; nothing here starts MainActivity.
 */
enum class CaptureLaunchMode(val word: String?) {
  /** The bare capture route (the widget's "N waiting" area): the route shows the queue. */
  OPEN(null),
  NOTE("note"),
  LINK("link"),
  PHOTO("photo"),
}

object CaptureLaunchLinks {
  const val BASE = "dude-devtools://savesphere/capture"

  fun link(mode: CaptureLaunchMode): String = if (mode.word == null) BASE else "$BASE?mode=${mode.word}"
}
