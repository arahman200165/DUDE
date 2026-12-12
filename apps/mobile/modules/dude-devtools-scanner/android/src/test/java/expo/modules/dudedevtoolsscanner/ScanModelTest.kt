package expo.modules.dudedevtoolsscanner

import java.io.File
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

class ScanModelTest {
  private lateinit var base: File

  @Before fun setUp() { base = File.createTempFile("scanmodel", "").also { it.delete(); it.mkdirs() } }
  @After fun tearDown() { base.deleteRecursively() }

  @Test fun pageLimitClampsToOneThroughTwenty() {
    assertEquals(ScanModel.DEFAULT_PAGES, ScanModel.pageLimit(null))
    assertEquals(ScanModel.DEFAULT_PAGES, ScanModel.pageLimit(0))
    assertEquals(ScanModel.DEFAULT_PAGES, ScanModel.pageLimit(-4))
    assertEquals(1, ScanModel.pageLimit(1))
    assertEquals(3, ScanModel.pageLimit(3))
    assertEquals(20, ScanModel.pageLimit(20))
    assertEquals(20, ScanModel.pageLimit(21))
    assertEquals(20, ScanModel.pageLimit(Int.MAX_VALUE))
  }

  @Test fun availableOnlyWhenPlayServicesReportSuccess() { assertNull(ScanModel.unavailableReason(0, null)) }

  @Test fun everyOtherPlayServicesStatusIsUnavailableNotAnError() {
    for (status in listOf(1, 2, 3, 9, 18, -1, 21, Int.MIN_VALUE)) assertEquals("play-services-$status", ScanModel.unavailableReason(status, null))
  }

  @Test fun anyExceptionIsUnavailable() {
    class MlKitException : RuntimeException()
    assertEquals("mlkit-unavailable", ScanModel.unavailableReason(null, MlKitException()))
    assertEquals("scanner-failed", ScanModel.unavailableReason(null, IllegalStateException()))
    assertEquals("scanner-failed", ScanModel.unavailableReason(null, OutOfMemoryError()))
    // A failing service status wins over an exception; a good one does not hide it.
    assertEquals("play-services-2", ScanModel.unavailableReason(2, IllegalStateException()))
    assertEquals("scanner-failed", ScanModel.unavailableReason(0, IllegalStateException()))
  }

  @Test fun resultCodeMapsToOkOrCancelled() {
    assertEquals("ok", ScanModel.statusOfResultCode(-1))
    assertEquals("cancelled", ScanModel.statusOfResultCode(0))
    assertEquals("cancelled", ScanModel.statusOfResultCode(1))
    assertEquals("cancelled", ScanModel.statusOfResultCode(Int.MAX_VALUE))
  }

  @Test fun scanIdsAreThirtyTwoLowerCaseHexDigitsAndNothingElse() {
    assertTrue(ScanModel.isScanId("0123456789abcdef0123456789abcdef"))
    for (bad in listOf(null, "", "..", "../x", "0123456789ABCDEF0123456789ABCDEF", "0123456789abcdef0123456789abcde", "0123456789abcdef0123456789abcdef0", "0123456789abcdef0123456789abcde/", "g123456789abcdef0123456789abcdef", "0123456789abcdef0123456789abcde\n")) assertFalse("$bad", ScanModel.isScanId(bad))
  }

  @Test fun scanDirectoryIsBelowTheScanRootAndOnlyForValidIds() {
    val files = File(base, "files")
    val id = "0123456789abcdef0123456789abcdef"
    assertEquals(File(File(files, "savesphere-scan"), id), ScanModel.scanDirectory(files, id))
    assertNull(ScanModel.scanDirectory(files, "../../etc"))
    assertNull(ScanModel.scanDirectory(files, null))
  }

  @Test fun isScanDirectoryRejectsEscapes() {
    val files = File(base, "files").also { it.mkdirs() }
    val id = "0123456789abcdef0123456789abcdef"
    val good = File(File(files, "savesphere-scan"), id).also { it.mkdirs() }
    assertTrue(ScanModel.isScanDirectory(files, good))
    assertFalse(ScanModel.isScanDirectory(files, File(files, "savesphere-scan")))
    assertFalse(ScanModel.isScanDirectory(files, files))
    assertFalse(ScanModel.isScanDirectory(files, File(files, "savesphere-scan/$id/../..")))
    assertFalse(ScanModel.isScanDirectory(files, File(files, "savesphere-capture")))
    val nested = File(good, "deeper").also { it.mkdirs() }
    assertFalse(ScanModel.isScanDirectory(files, nested))
    val sibling = File(files, "savesphere-scan-evil/$id").also { it.mkdirs() }
    assertFalse(ScanModel.isScanDirectory(files, sibling))
  }

  @Test fun pageFileNamesSortAndCarryNoUserData() {
    assertEquals("page-001.jpg", ScanModel.pageFileName(0))
    assertEquals("page-020.jpg", ScanModel.pageFileName(19))
    assertNotNull(Regex("^page-\\d{3}\\.jpg$").matchEntire(ScanModel.pageFileName(7)))
  }

  @Test fun copyBudgetNeverPassesTheOwnOrTheTotalCeiling() {
    assertEquals(ScanModel.MAX_PAGE_BYTES, ScanModel.copyBudget(false, 0))
    assertEquals(ScanModel.MAX_PDF_BYTES, ScanModel.copyBudget(true, 0))
    assertEquals(5L, ScanModel.copyBudget(false, ScanModel.MAX_TOTAL_BYTES - 5))
    assertEquals(0L, ScanModel.copyBudget(true, ScanModel.MAX_TOTAL_BYTES))
    assertEquals(0L, ScanModel.copyBudget(false, ScanModel.MAX_TOTAL_BYTES + 10))
  }
}
