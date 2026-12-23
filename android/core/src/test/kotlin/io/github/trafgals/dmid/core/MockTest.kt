package io.github.trafgals.dmid.core

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Test

/** The other tests rely on this. */
class MockTest {
	/** Review 6486064016: a command that is quickly done overtook one that takes a while. */
	@Test fun commandsAreCarriedOutOneAfterTheOther() = Mock().use { mock ->
		val publish = JSONObject().put("revision", 0).put("text", """{"files":[]}""")
		val answers = mock.tellAll(mapOf("publish" to publish), mapOf("rate" to 0))
		assertEquals(listOf(true, false), answers.map { it.has("library") })
	}
}
