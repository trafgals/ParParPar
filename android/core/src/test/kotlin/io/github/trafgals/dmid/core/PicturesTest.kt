package io.github.trafgals.dmid.core

import java.util.concurrent.Executor
import org.junit.Assert.assertEquals
import org.junit.Test

/** Review 6472128926: what a place shows was asked on the wrong thread, so a picture could stay missing. */
class PicturesTest {
	private class Later : Executor {
		private val work = ArrayDeque<Runnable>()
		override fun execute(r: Runnable) { work.add(r) }
		fun run() { while(work.isNotEmpty()) work.removeFirst().run() }
	}
	private class Place(val name: String)

	private val workers = Later(); private val screen = Later()
	private val loaded = ArrayList<Int>(); private val shown = ArrayList<String>()
	private var onload = {}
	private val pictures = Pictures<Place, String>(workers, screen, { n -> loaded.add(n); onload(); if(n == 9) null else "picture $n" }) { n, picture, place ->
		shown.add("$n: $picture at ${place?.name}")
	}
	private val a = Place("a"); private val b = Place("b")

	@Test fun showsEachPictureInItsPlace() {
		pictures.want(a, 1)
		pictures.want(b, 2)
		workers.run()
		assertEquals(listOf<String>(), shown) // only on the screen's thread
		screen.run()
		assertEquals(listOf("1: picture 1 at a", "2: picture 2 at b"), shown)
	}

	@Test fun doesNotLoadWhatWasScrolledPast() {
		pictures.want(a, 1)
		pictures.want(a, 2)
		pictures.want(b, 3)
		pictures.forget(b)
		workers.run()
		screen.run()
		assertEquals(listOf(2), loaded)
		assertEquals(listOf("2: picture 2 at a"), shown)
	}

	@Test fun aPictureThatComesLateDoesNotReplaceAnother() {
		pictures.want(a, 1)
		onload = { onload = {}; pictures.want(a, 2) }
		workers.run()
		screen.run()
		assertEquals(listOf("1: picture 1 at null", "2: picture 2 at a"), shown)
	}

	@Test fun aPictureThatDoesNotComeCanBeWantedAgain() {
		repeat(2) { pictures.want(a, 9); workers.run(); screen.run() }
		assertEquals(listOf(9, 9), loaded)
		assertEquals(listOf<String>(), shown)
	}
}
