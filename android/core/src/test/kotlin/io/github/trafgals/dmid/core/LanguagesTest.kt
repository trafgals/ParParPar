package io.github.trafgals.dmid.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class LanguagesTest {
	@Test fun languagesAreComparedWithoutTheirCountry() {
		assertTrue(Languages.same("pt-BR", "pt"))
		assertTrue(Languages.same("DE", "de"))
		assertFalse(Languages.same("en", "de"))
	}

	@Test fun aFilmBeginsWithTheLanguagesThatWereChosenBefore() {
		val sounds = listOf("en", "de-AT", ""); val texts = listOf("de" to true, "en" to false, "de" to false, "en" to true)
		assertEquals("nothing chosen yet: the first, and what is foreign in it", Pair(0, 3), Languages.wanted(sounds, texts, null, null))
		assertEquals(Pair(1, 0), Languages.wanted(sounds, texts, "de", null))
		assertEquals(Pair(1, 1), Languages.wanted(sounds, texts, "de", "en-US"))
		assertEquals("no subtitles, but signs still have to be understood", Pair(0, 3), Languages.wanted(sounds, texts, "en", ""))
		assertEquals("neither is there", Pair(0, 3), Languages.wanted(sounds, texts, "fr", "fr"))
		assertEquals(Pair(0, -1), Languages.wanted(sounds, listOf("fr" to true, "fr" to false), "", ""))
		assertEquals("nobody knows what is spoken", Pair(0, -1), Languages.wanted(listOf("", ""), listOf("" to true, "de" to true), "de", null))
		assertEquals(Pair(0, -1), Languages.wanted(listOf(), listOf(), "de", "de"))
	}
}
