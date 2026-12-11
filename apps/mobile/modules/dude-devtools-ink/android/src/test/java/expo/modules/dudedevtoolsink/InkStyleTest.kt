package expo.modules.dudedevtoolsink

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class InkStyleTest {
  @Test fun toolNamesMapToThePortableToolAndBrush() {
    assertEquals(Pair("pen", "pressure-pen"), InkToolKind.parse("pen").let { it.portableTool to it.portableBrush })
    assertEquals(Pair("pen", "marker"), InkToolKind.parse("marker").let { it.portableTool to it.portableBrush })
    assertEquals(Pair("highlighter", "highlighter"), InkToolKind.parse("highlighter").let { it.portableTool to it.portableBrush })
  }

  @Test fun anUnknownToolFallsBackToThePen() {
    assertEquals(InkToolKind.PEN, InkToolKind.parse(null))
    assertEquals(InkToolKind.PEN, InkToolKind.parse("lasso"))
    assertEquals(InkToolKind.PEN, InkToolKind.parse(""))
  }

  @Test fun colourAcceptsUnsignedAndSignedArgbAndDefaultsToBlack() {
    assertEquals(0xFF101010.toInt(), colourFromJs(4279242768.0))
    assertEquals(0xFF101010.toInt(), colourFromJs(0xFF101010.toInt().toDouble()))
    assertEquals(0x80FF0000.toInt(), colourFromJs(0x80FF0000L.toDouble()))
    assertEquals(DEFAULT_WET_ARGB, colourFromJs(null))
    assertEquals(DEFAULT_WET_ARGB, colourFromJs(Double.NaN))
    assertEquals(0xFF000000.toInt(), DEFAULT_WET_ARGB)
  }

  @Test fun colourRoundTripsToTheUnsignedNumber() {
    assertEquals(4279242768.0, colourToJs(0xFF101010.toInt())!!, 0.0)
    assertNull(colourToJs(null))
  }

  @Test fun brushSizeIsClampedAndEpsilonIsTheSmallerOfTenthAndQuarter() {
    assertEquals(DEFAULT_BRUSH_SIZE, clampBrushSize(null), 0f)
    assertEquals(DEFAULT_BRUSH_SIZE, clampBrushSize(Double.NaN), 0f)
    assertEquals(MIN_BRUSH_SIZE, clampBrushSize(0.0), 0f)
    assertEquals(MAX_BRUSH_SIZE, clampBrushSize(1e9), 0f)
    assertEquals(5f, clampBrushSize(5.0), 0f)
    assertEquals(0.1f, brushEpsilon(5f), 0f)
    assertEquals(0.1f, brushEpsilon(1f), 0f)
    assertEquals(0.05f, brushEpsilon(0.2f), 1e-6f)
  }
}
