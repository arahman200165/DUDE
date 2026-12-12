package expo.modules.dudedevtoolsscanner

import java.io.ByteArrayInputStream
import java.io.File
import java.io.IOException
import java.io.InputStream
import org.junit.After
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

class ScanCopierTest {
  private lateinit var dir: File

  @Before fun setUp() { dir = File.createTempFile("scancopy", "").also { it.delete(); it.mkdirs() } }
  @After fun tearDown() { dir.deleteRecursively() }

  @Test fun copiesTheBytesAndLeavesNoPartial() {
    val bytes = ByteArray(200_000) { (it % 251).toByte() }
    val target = File(dir, "page-001.jpg")
    assertEquals(ScanCopier.Outcome.Copied(200_000), ScanCopier.copy(ByteArrayInputStream(bytes), target, 1_000_000))
    assertArrayEquals(bytes, target.readBytes())
    assertFalse(File(dir, "page-001.jpg.partial").exists())
  }

  @Test fun aCopyPastTheCeilingIsRefusedNotTruncatedAndLeavesNothing() {
    val target = File(dir, "page-001.jpg")
    assertEquals(ScanCopier.Outcome.TooLarge, ScanCopier.copy(ByteArrayInputStream(ByteArray(100_000)), target, 99_999))
    assertFalse(target.exists())
    assertFalse(File(dir, "page-001.jpg.partial").exists())
  }

  @Test fun theCeilingItselfIsAllowed() {
    assertEquals(ScanCopier.Outcome.Copied(1000), ScanCopier.copy(ByteArrayInputStream(ByteArray(1000) { 1 }), File(dir, "a"), 1000))
  }

  @Test fun aZeroBudgetRefusesAnyContent() {
    assertEquals(ScanCopier.Outcome.TooLarge, ScanCopier.copy(ByteArrayInputStream(ByteArray(1)), File(dir, "a"), 0))
  }

  @Test fun anEmptyOrMissingSourceFailsAndLeavesNothing() {
    assertEquals(ScanCopier.Outcome.Failed, ScanCopier.copy(ByteArrayInputStream(ByteArray(0)), File(dir, "a"), 1000))
    assertEquals(ScanCopier.Outcome.Failed, ScanCopier.copy(null, File(dir, "b"), 1000))
    assertEquals(emptyList<String>(), dir.list()!!.toList())
  }

  @Test fun aReadErrorHalfWayFailsAndLeavesNothing() {
    val broken = object : InputStream() {
      private var sent = 0
      override fun read(): Int = throw IOException("boom")
      override fun read(b: ByteArray, off: Int, len: Int): Int { if (sent > 0) throw IOException("boom"); sent = 1; b.fill(7, off, off + minOf(len, 10)); return minOf(len, 10) }
    }
    assertEquals(ScanCopier.Outcome.Failed, ScanCopier.copy(broken, File(dir, "page-001.jpg"), 1_000_000))
    assertTrue(dir.list()!!.isEmpty())
  }
}
