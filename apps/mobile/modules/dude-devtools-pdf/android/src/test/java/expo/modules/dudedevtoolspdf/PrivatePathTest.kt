package expo.modules.dudedevtoolspdf

import java.io.File
import org.junit.After
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

class PrivatePathTest {
  private lateinit var base: File
  private lateinit var root: File
  private lateinit var outside: File

  @Before fun setUp() {
    base = File.createTempFile("pdfpath", "").also { it.delete(); it.mkdirs() }
    root = File(base, "files").also { it.mkdirs() }
    File(root, "savesphere-blobs").mkdirs()
    outside = File(base, "outside").also { it.mkdirs() }
    File(root, "savesphere-blobs/abc").writeText("x")
    File(outside, "secret.pdf").writeText("x")
    File(root, "directory").mkdirs()
  }

  @After fun tearDown() { base.deleteRecursively() }

  @Test fun aRegularFileBelowTheRootIsAllowed() { assertTrue(PrivatePath.isInside(root, File(root, "savesphere-blobs/abc"))) }

  @Test fun theRootItselfADirectoryAndAMissingFileAreNot() {
    assertFalse(PrivatePath.isInside(root, root))
    assertFalse(PrivatePath.isInside(root, File(root, "directory")))
    assertFalse(PrivatePath.isInside(root, File(root, "savesphere-blobs/missing")))
  }

  @Test fun aFileOutsideTheRootIsNot() {
    assertFalse(PrivatePath.isInside(root, File(outside, "secret.pdf")))
    // A sibling whose name starts like the root must not pass a plain prefix check.
    val sibling = File(base, "files-evil").also { it.mkdirs() }
    File(sibling, "a.pdf").writeText("x")
    assertFalse(PrivatePath.isInside(root, File(sibling, "a.pdf")))
  }

  @Test fun parentTraversalIsResolvedBeforeTheCheck() {
    assertFalse(PrivatePath.isInside(root, File(root, "savesphere-blobs/../../outside/secret.pdf")))
    assertTrue(PrivatePath.isInside(root, File(root, "savesphere-blobs/../savesphere-blobs/abc")))
  }
}
