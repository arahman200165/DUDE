package expo.modules.dudedevtoolsink

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class InkGeometryTest {
  private val rect = InkRect(10.0, 20.0, 100.0, 50.0)

  @Test fun portableUnitLengthIs254Over96() {
    assertEquals(2.54f / 96f, PORTABLE_UNIT_CM, 0f)
    assertEquals(0.026458f, PORTABLE_UNIT_CM, 1e-6f)
  }

  @Test fun rectIsScaledToViewPixelsByThePixelRatio() {
    val vp = InkViewport.of(rect, 3.0)!!
    assertEquals(30f, vp.leftPx, 0f)
    assertEquals(60f, vp.topPx, 0f)
    assertEquals(330f, vp.rightPx, 0f)
    assertEquals(210f, vp.bottomPx, 0f)
  }

  @Test fun containsIsInclusiveAtTopLeftAndExclusiveAtBottomRight() {
    val vp = InkViewport.of(rect, 2.0)!!
    assertTrue(vp.containsPx(20f, 40f))
    assertTrue(vp.containsPx(219.9f, 139.9f))
    assertFalse(vp.containsPx(220f, 100f))
    assertFalse(vp.containsPx(100f, 140f))
    assertFalse(vp.containsPx(19.9f, 100f))
    assertFalse(vp.containsPx(100f, 39.9f))
  }

  @Test fun viewPixelsMapToContainerCssPixelsRelativeToTheRectOrigin() {
    val vp = InkViewport.of(rect, 3.0)!!
    assertEquals(0f, vp.toContainerX(30f), 1e-6f)
    assertEquals(0f, vp.toContainerY(60f), 1e-6f)
    assertEquals(100f, vp.toContainerX(330f), 1e-4f)
    assertEquals(50f, vp.toContainerY(210f), 1e-4f)
    assertEquals(12.5f, vp.toContainerX(30f + 37.5f), 1e-4f)
  }

  @Test fun strokeToViewMatrixIsScaleThenTranslate() {
    val vp = InkViewport.of(rect, 2.5)!!
    val m = vp.strokeToViewValues()
    // Matrix.setValues order: MSCALE_X, MSKEW_X, MTRANS_X, MSKEW_Y, MSCALE_Y, MTRANS_Y, MPERSP_0..2
    assertEquals(listOf(2.5f, 0f, 25f, 0f, 2.5f, 50f, 0f, 0f, 1f), m.toList())
    // a container point (4, 6) lands at view pixel (4 * 2.5 + 25, 6 * 2.5 + 50), and the inverse mapping agrees
    val vx = m[0] * 4f + m[1] * 6f + m[2]
    val vy = m[3] * 4f + m[4] * 6f + m[5]
    assertEquals(35f, vx, 1e-5f)
    assertEquals(65f, vy, 1e-5f)
    assertEquals(4f, vp.toContainerX(vx), 1e-5f)
    assertEquals(6f, vp.toContainerY(vy), 1e-5f)
  }

  @Test fun anUnusableRectOrRatioGivesNoViewport() {
    assertNull(InkViewport.of(null, 3.0))
    assertNull(InkViewport.of(InkRect(0.0, 0.0, 0.0, 10.0), 3.0))
    assertNull(InkViewport.of(InkRect(0.0, 0.0, 10.0, -1.0), 3.0))
    assertNull(InkViewport.of(InkRect(Double.NaN, 0.0, 10.0, 10.0), 3.0))
    assertNull(InkViewport.of(rect, 0.0))
    assertNull(InkViewport.of(rect, Double.NaN))
    assertNull(InkViewport.of(rect, -1.0))
    assertNull(InkViewport.of(rect, 100.0))
    assertNotNull(InkViewport.of(rect, 1.0))
  }
}
