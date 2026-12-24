package io.github.trafgals.dmid.core

import io.github.trafgals.dmid.core.FullScreen.Way
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class FullScreenTest {
	/** A phone turns a while after it was asked to, unless its owner holds it like that already. */
	private class Phone(var held: Int = 0, override var sideways: Boolean = false, override val phone: Boolean = true, val slim: Boolean = phone) : FullScreen.Window {
		var wide = true
		override val low get() = slim && sideways
		var way = Way.ANY
		var changes = 0
		val full = FullScreen(this, { wide }) { changes++ }
		override fun turn(way: Way) { this.way = way }
		/** It has turned as far as it wants to. */
		fun settle() {
			sideways = when(way) { Way.SIDEWAYS -> true; Way.UPRIGHT -> false; Way.ANY -> held == 90 }
			full.decide()
		}
		fun hold(degrees: Int) {
			held = degrees
			full.held(degrees)
			settle()
		}
	}

	@Test fun turningThePhoneIsEnough() = Phone().run {
		assertFalse(full.on)
		hold(90)
		assertTrue(full.on)
		hold(0)
		assertFalse(full.on)
		assertEquals(2, changes)
	}

	/** Review 6490821420. */
	@Test fun aPhoneThatIsSidewaysAlreadyBeginsWithTheWholeScreen() = Phone(90, true).run {
		assertTrue(full.on)
		full.decide()
		assertTrue(full.on)
		assertEquals(0, changes)
	}
	/** Review 6492710611 P2: some that fold are so broad that there is room for the page even then. */
	@Test fun aBroadPhoneKeepsThePage() = Phone(slim = false).run {
		hold(90)
		assertTrue(sideways)
		assertFalse(full.on)
		full.toggle()
		assertTrue(full.on)
		full.toggle()
		assertFalse(full.on)
		assertEquals(Way.UPRIGHT, way)
	}
	@Test fun aTabletDoesNot() = Phone(90, true, phone = false).run {
		assertFalse(full.on)
		full.toggle()
		assertTrue(full.on)
		assertEquals(Way.ANY, way)
		full.toggle()
		assertFalse(full.on)
	}

	@Test fun theButtonTurnsThePicture() = Phone().run {
		full.toggle()
		assertEquals(Way.SIDEWAYS, way)
		settle()
		assertTrue(full.on)
		// The viewer follows with the phone. Now it decides again.
		hold(90)
		assertEquals(Way.ANY, way)
		assertTrue(full.on)
		// And back, while still holding it sideways.
		full.toggle()
		assertEquals(Way.UPRIGHT, way)
		settle()
		assertFalse(full.on)
		hold(0)
		assertEquals(Way.ANY, way)
		hold(90)
		assertTrue(full.on)
	}

	/** Review 6490821420. */
	@Test fun whoeverChangesTheirMindDoesNotEndUpThere() = Phone().run {
		full.toggle()
		full.toggle() // before the phone has turned
		assertFalse(full.on)
		settle()
		assertFalse(full.on)
		assertFalse(sideways)
		assertEquals(Way.ANY, way)
		// The same the other way round.
		full.toggle()
		settle()
		full.toggle()
		full.toggle()
		settle()
		assertTrue(full.on)
		assertTrue(sideways)
	}

	@Test fun aTallFilmStaysUpright() = Phone().run {
		wide = false
		full.toggle()
		assertTrue(full.on)
		settle()
		assertTrue(full.on)
		assertFalse(sideways)
		full.leave()
		assertFalse(full.on)
	}
}
