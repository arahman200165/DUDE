package expo.modules.dudedevtoolsink

/** The strokes of one line of handwriting (in drawing order) and the line's box. */
class InkLine(val strokes: List<InputStroke>, val top: Float, val bottom: Float, val left: Float, val right: Float) {
  val height: Float get() = bottom - top
  val width: Float get() = right - left
}

/**
 * Splits a container's strokes into lines of handwriting (32-SS4, Milestone 973). ML Kit's Digital Ink recognizer reads one line of text per call, so a note's page of handwriting is cut here first.
 *
 * The rule is geometric and small: a stroke joins the existing line it overlaps most vertically when that overlap is at least half of the smaller of the two heights (the dot of an `i` and the bar of
 * a `t` are drawn after their word, and still belong to it), otherwise it starts a line. Strokes are taken in drawing order; a line grows with every stroke that joins it. Lines come back top to
 * bottom, and the strokes of one line stay in drawing order. A single-line page is therefore one call; a stroke taller than the page's lines (a big underline across several lines) joins the line it
 * overlaps most, which is still a defined answer rather than a crash.
 */
object LineSegmenter {
  const val MIN_OVERLAP_RATIO = 0.5f
  /** A line's box is widened by this share of its height above and below when matching, so the dot of an `i` (which floats above the word's body) still joins it. */
  const val VERTICAL_SLACK = 0.25f
  /** A hard cap on lines (the stored record keeps at most 200). */
  const val MAX_LINES = 200

  private class Builder(var top: Float, var bottom: Float, var left: Float, var right: Float) {
    val strokes = ArrayList<InputStroke>()
  }

  fun split(strokes: List<InputStroke>): List<InkLine> {
    val lines = ArrayList<Builder>()
    for (stroke in strokes) {
      if (stroke.points.isEmpty()) continue
      val top = stroke.minY
      val bottom = stroke.maxY
      val height = Math.max(bottom - top, 1f)
      var best: Builder? = null
      var bestRatio = 0f
      for (line in lines) {
        val lineHeight = Math.max(line.bottom - line.top, 1f)
        val slack = lineHeight * VERTICAL_SLACK
        val overlap = Math.min(bottom, line.bottom + slack) - Math.max(top, line.top - slack)
        val smaller = Math.max(Math.min(height, lineHeight), 1f)
        val ratio = overlap / smaller
        if (ratio >= MIN_OVERLAP_RATIO && ratio > bestRatio) {
          best = line
          bestRatio = ratio
        }
      }
      val target = best ?: Builder(top, bottom, stroke.minX, stroke.maxX).also { lines.add(it) }
      if (best != null) {
        target.top = Math.min(target.top, top)
        target.bottom = Math.max(target.bottom, bottom)
        target.left = Math.min(target.left, stroke.minX)
        target.right = Math.max(target.right, stroke.maxX)
      }
      target.strokes.add(stroke)
    }
    return lines.sortedBy { it.top }.take(MAX_LINES).map { InkLine(it.strokes, it.top, it.bottom, it.left, it.right) }
  }
}
