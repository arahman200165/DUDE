package expo.modules.dudedevtoolsink

import com.google.mlkit.common.model.DownloadConditions
import com.google.mlkit.common.model.RemoteModelManager
import com.google.mlkit.vision.digitalink.recognition.DigitalInkRecognition
import com.google.mlkit.vision.digitalink.recognition.DigitalInkRecognitionModel
import com.google.mlkit.vision.digitalink.recognition.DigitalInkRecognitionModelIdentifier
import com.google.mlkit.vision.digitalink.recognition.DigitalInkRecognizer
import com.google.mlkit.vision.digitalink.recognition.DigitalInkRecognizerOptions
import com.google.mlkit.vision.digitalink.recognition.Ink
import com.google.mlkit.vision.digitalink.recognition.RecognitionContext
import com.google.mlkit.vision.digitalink.recognition.WritingArea

/**
 * The only class that names ML Kit (32-SS4, Milestone 973, PD-224). It implements [InkRecognitionPort] over ML Kit Digital Ink Recognition 19.0.0, English (`en-US`):
 * the on-device model is fetched once by ML Kit's `RemoteModelManager` from Google (only when [downloadModel] is called, which `HandwritingService` does after the owner's consent), and
 * recognition itself runs on the device. Failures are reported as closed words (`failed`), never as the exception's text.
 *
 * Nothing here runs on a CI emulator (no Play services, no model), so it is covered by the JVM tests only through the port and is a physical-device pass (PD-237).
 */
class MlKitInkBackend : InkRecognitionPort {
  private val model: DigitalInkRecognitionModel? by lazy {
    try {
      DigitalInkRecognitionModel.builder(DigitalInkRecognitionModelIdentifier.EN_US).build()
    } catch (e: Exception) {
      null
    }
  }
  private var recognizer: DigitalInkRecognizer? = null

  @Synchronized
  private fun client(model: DigitalInkRecognitionModel): DigitalInkRecognizer {
    val existing = recognizer
    if (existing != null) return existing
    val created = DigitalInkRecognition.getClient(DigitalInkRecognizerOptions.builder(model).setMaxResultCount(1).build())
    recognizer = created
    return created
  }

  override fun isModelDownloaded(done: (Boolean?, String?) -> Unit) {
    val model = model ?: return done(null, "failed")
    try {
      RemoteModelManager.getInstance().isModelDownloaded(model)
        .addOnSuccessListener { done(it, null) }
        .addOnFailureListener { done(null, "failed") }
    } catch (e: Exception) {
      done(null, "failed")
    }
  }

  override fun downloadModel(done: (Boolean, String?) -> Unit) {
    val model = model ?: return done(false, "failed")
    try {
      // Default conditions: the owner accepted the download by name; Wi-Fi is not demanded.
      RemoteModelManager.getInstance().download(model, DownloadConditions.Builder().build())
        .addOnSuccessListener { done(true, null) }
        .addOnFailureListener { done(false, "failed") }
    } catch (e: Exception) {
      done(false, "failed")
    }
  }

  override fun recognizeLine(strokes: List<InputStroke>, preContext: String, writingWidth: Float, writingHeight: Float, done: (List<RecognizedCandidate>?, String?) -> Unit) {
    val model = model ?: return done(null, "failed")
    try {
      val ink = Ink.builder()
      for (stroke in strokes) {
        val builder = Ink.Stroke.builder()
        for (point in stroke.points) builder.addPoint(Ink.Point.create(point.x, point.y, point.tMs))
        ink.addStroke(builder.build())
      }
      val context = RecognitionContext.builder().setPreContext(preContext).setWritingArea(WritingArea(writingWidth, writingHeight)).build()
      client(model).recognize(ink.build(), context)
        .addOnSuccessListener { result -> done(result.candidates.map { RecognizedCandidate(it.text, it.score) }, null) }
        .addOnFailureListener { done(null, "failed") }
    } catch (e: Exception) {
      done(null, "failed")
    }
  }

  /** Releases the recognizer (the module is destroyed). */
  @Synchronized
  fun close() {
    try {
      recognizer?.close()
    } catch (e: Exception) {
      // nothing to do: the process is going away
    }
    recognizer = null
  }
}
