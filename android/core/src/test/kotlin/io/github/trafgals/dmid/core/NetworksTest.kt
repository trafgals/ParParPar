package io.github.trafgals.dmid.core

import org.junit.Assert.assertEquals
import org.junit.Test

class NetworksTest {
	private val networks = Networks().apply { next() }
	private val film = networks.Comeback()
	private var tries = 0

	@Test fun whatFailedIsDoneAgainOnTheNextNetwork() {
		film.begin()
		film.plan { tries++ }
		repeat(2) { film.check() }
		assertEquals("nothing has changed", 0, tries)
		networks.next()
		repeat(2) { film.check() }
		assertEquals("once", 1, tries)
	}

	/**
	 * It can take a while to fail, and a film plays on from what it has in reserve before the viewer hears of the problem.
	 * Review 6497574600: when it failed counted, and not when it had begun.
	 */
	@Test fun aNetworkThatCameMeanwhileCountsAsWell() {
		film.begin()
		networks.next()
		film.plan { tries++ }
		assertEquals(1, tries)
		film.begin()
		film.plan { tries++ }
		film.check()
		assertEquals("this time it began on the new one", 1, tries)
	}

	@Test fun thereIsOneTryForEachNetwork() {
		// Something else is wrong as well, for example with a cover.
		fun plan() { film.plan { tries++; plan() } }
		plan()
		for(i in 0..3) {
			assertEquals(i, tries)
			networks.next()
			film.check()
		}
		assertEquals(4, tries)
	}

	@Test fun whatSomebodyHasDoneIsNotDoneAgain() {
		film.begin()
		film.plan { tries++ }
		film.forget()
		networks.next()
		film.check()
		assertEquals(0, tries)
	}
}
