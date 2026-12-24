package io.github.trafgals.dmid.core

import org.junit.Assert.assertEquals
import org.junit.Test

class NetworksTest {
	private val networks = Networks().apply { next() }
	private val film = networks.Comeback()
	private var tries = 0

	@Test fun whatFailedIsDoneAgainOnTheNextNetwork() {
		film.failed()
		film.plan { tries++ }
		repeat(2) { film.check() }
		assertEquals("nothing has changed", 0, tries)
		networks.next()
		repeat(2) { film.check() }
		assertEquals("once", 1, tries)
	}

	/** A film plays on for a while from what it has in reserve. Only when that is over does the viewer hear of the problem. */
	@Test fun aNetworkThatCameBeforeTheMessageCountsAsWell() {
		film.failed()
		networks.next()
		film.plan { tries++ }
		assertEquals(1, tries)
		film.failed()
		film.plan { tries++ }
		film.check()
		assertEquals("this time it failed on the new one", 1, tries)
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
	}

	@Test fun whatSomebodyHasDoneIsNotDoneAgain() {
		film.failed()
		film.plan { tries++ }
		film.forget()
		networks.next()
		film.check()
		assertEquals(0, tries)
	}
}
