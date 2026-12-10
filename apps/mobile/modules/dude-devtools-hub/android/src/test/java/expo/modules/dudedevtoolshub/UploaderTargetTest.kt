package expo.modules.dudedevtoolshub

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

/** `target.json` (32-SS3, Milestone 902, PD-186): strict parsing, no secret field, plain JVM. */
class UploaderTargetTest {
  private val pin = "A".repeat(43)
  private val device = "0198a1b2-c3d4-7e5f-8a6b-7c8d9e0f1a2b"
  private val hub = "0198a1b2-c3d4-7e5f-8a6b-111111111111"
  private val keyRef = "${"k".repeat(43)}.0198a1b2-c3d4-7e5f-8a6b-222222222222"

  private fun json(hubUrl: String = "https://hub.local:47600", pins: String = "[\"$pin\"]", domain: String? = null, extra: String = "", key: String = keyRef, epoch: String = "3") =
    "{\"version\":1,\"hubUrl\":\"$hubUrl\",\"pins\":$pins,\"publicCaDomain\":${if (domain == null) "null" else "\"$domain\""},\"deviceId\":\"$device\",\"hubInstanceId\":\"$hub\",\"authorityEpoch\":$epoch,\"keyRef\":\"$key\"$extra}"

  @Test fun parsesAPinnedTarget() {
    val target = UploaderTarget.parse(json(extra = ",\"trustMode\":\"pinned\""))
    assertEquals("https://hub.local:47600", target.hubUrl)
    assertEquals(listOf(pin), target.pins)
    assertNull(target.publicCaDomain)
    assertEquals(3L, target.authorityEpoch)
    assertEquals(keyRef, target.keyRef)
  }

  @Test fun parsesAPublicCaTargetWithNoPins() {
    val target = UploaderTarget.parse(json(hubUrl = "https://hub.example.com", pins = "[]", domain = "hub.example.com", extra = ",\"trustMode\":\"public-ca\""))
    assertEquals("hub.example.com", target.publicCaDomain)
    assertTrue(target.pins.isEmpty())
  }

  @Test fun refusesAnythingThatIsNotAWholeValidTarget() {
    val bad = listOf(
      json(hubUrl = "http://hub.local:47600"),
      json(pins = "[]"),
      json(pins = "[\"short\"]"),
      json(hubUrl = "https://hub.example.com", pins = "[\"$pin\"]", domain = "hub.example.com", extra = ",\"trustMode\":\"public-ca\""),
      json(extra = ",\"trustMode\":\"public-ca\""),
      json(hubUrl = "https://hub.example.com", pins = "[]", domain = "hub.example.com", extra = ",\"trustMode\":\"pinned\""),
      json(hubUrl = "https://10.0.0.5", pins = "[]", domain = "10.0.0.5"),
      json(key = "not-a-key-ref"),
      json(epoch = "-1"),
      "{}",
      "not json",
      json(extra = ",\"pad\":\"${"x".repeat(UploaderTarget.MAX_BYTES)}\""),
      json().replace("\"version\":1", "\"version\":2"),
    )
    for (text in bad) assertThrows(Exception::class.java) { UploaderTarget.parse(text) }
  }

  @Test fun theTargetTypeHasNoRoomForASecret() {
    val fields = UploaderTarget::class.java.declaredFields.filter { !java.lang.reflect.Modifier.isStatic(it.modifiers) }.map { it.name }.toSet()
    assertEquals(setOf("hubUrl", "pins", "publicCaDomain", "deviceId", "hubInstanceId", "authorityEpoch", "keyRef"), fields)
  }
}
