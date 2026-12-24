package io.github.trafgals.dmid.core

import java.util.concurrent.Executor
import java.util.concurrent.RejectedExecutionException
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Test

/** Reviews 6472128926 (what a place shows was asked on the wrong thread) and 6486064016 (how covers are kept). */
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
	private val networks = Networks()
	// Pictures from 9 on cannot be had. Each takes up as much room as its number says.
	private val pictures = Pictures<Place, Int, String>(workers, screen, networks, 10, { it.substringAfter(' ').toInt() },
		{ n -> loaded.add(n); onload(); if(n < 9) "picture $n" else null }) { place, picture -> shown.add("${place.name}: $picture") }
	private val a = Place("a"); private val b = Place("b")

	private fun run() { workers.run(); screen.run() }

	@Test fun showsEachPictureInItsPlace() {
		assertNull(pictures.want(a, 1))
		assertNull(pictures.want(b, 2))
		workers.run()
		assertEquals(listOf<String>(), shown) // only on the screen's thread
		screen.run()
		assertEquals(listOf("a: picture 1", "b: picture 2"), shown)
		assertEquals("one that is there does not have to be loaded", "picture 1", pictures.want(b, 1))
		run()
		assertEquals(listOf(1, 2), loaded)
	}

	@Test fun doesNotLoadWhatWasScrolledPast() {
		pictures.want(a, 1)
		pictures.want(a, 2)
		pictures.want(b, 3)
		pictures.forget(b)
		run()
		assertEquals(listOf(2), loaded)
		assertEquals(listOf("a: picture 2"), shown)
		pictures.want(b, 3)
		run()
		assertEquals("back again", listOf("a: picture 2", "b: picture 3"), shown)
	}

	@Test fun aPictureThatComesLateDoesNotReplaceAnother() {
		pictures.want(a, 1)
		onload = { onload = {}; pictures.want(a, 2) }
		run()
		assertEquals(listOf("a: picture 2"), shown)
	}

	@Test fun aPlaceIsToldWhenThereIsNoPicture() {
		repeat(2) { assertNull(pictures.want(a, 9)); run() }
		assertEquals("it can be tried again", listOf(9, 9), loaded)
		assertEquals("so that it does not stay blank", listOf("a: null", "a: null"), shown)
	}

	/** Review 6488356338 P2 */
	@Test fun aPictureThatCannotBeReadDoesNoHarm() {
		onload = { onload = {}; throw OutOfMemoryError("a huge one") }
		pictures.want(a, 1)
		run()
		assertEquals(listOf("a: null"), shown)
		pictures.want(a, 1)
		run()
		assertEquals("it can be tried again", listOf("a: null", "a: picture 1"), shown)
	}

	/** Review 6488356338 P2: the app was in the background for a moment, which had ended what was being loaded. */
	@Test fun whoeverAsksAgainMeanwhileGetsAnotherTry() {
		var there = false; var again = {}
		val pictures = Pictures<Place, Int, String>(workers, screen, networks, 10, { 1 }, { n -> loaded.add(n); again(); if(there) "picture $n" else null }) { place, picture -> shown.add("${place.name}: $picture") }
		pictures.want(a, 1)
		again = { again = {}; there = true; pictures.forget(a); assertNull(pictures.want(a, 1)); there = false }
		workers.run() // the first try fails, but somebody has asked again since it began
		there = true
		run()
		run()
		assertEquals(listOf(1, 1), loaded)
		assertEquals(listOf("a: picture 1"), shown)
		// If it does not work then either, that is it.
		there = false
		pictures.want(a, 2)
		again = { again = {}; pictures.want(b, 2) }
		repeat(4) { run() }
		assertEquals(listOf(1, 1, 2, 2), loaded)
		assertEquals(listOf("a: null", "b: null"), shown.drop(1).sorted())
	}

	/** Review 6497574600: each of several that are on their way can fail before there is another network, or after. */
	@Test fun whatCannotBeHadIsAskedForAgainOnTheNextNetwork() {
		var there = false; var meanwhile = {}
		val pictures = Pictures<Place, Int, String>(workers, screen, networks, 10, { 1 }, { n -> loaded.add(n); meanwhile(); if(there || n == 1) "picture $n" else null }) { place, picture -> shown.add("${place.name}: $picture") }
		fun all(what: ArrayList<out Any>) = what.toList().also { what.clear() }
		val c = Place("c"); val d = Place("d")
		pictures.want(a, 1)
		pictures.want(b, 2)
		pictures.want(c, 2)
		pictures.want(d, 3)
		run()
		pictures.check()
		run()
		assertEquals("nothing has changed", listOf(1, 2, 3), all(loaded))
		assertEquals(listOf("a: picture 1", "b: null", "c: null", "d: null"), all(shown).map { it.toString() }.sorted())
		pictures.forget(d)
		networks.next()
		repeat(2) { pictures.check() }
		run()
		assertEquals("only what a place is for, and that once", listOf(2), all(loaded))
		assertEquals(listOf("b: null", "c: null"), all(shown).map { it.toString() }.sorted())
		// This try does not work either, but there is another network before it is over.
		networks.next()
		pictures.check()
		meanwhile = { meanwhile = {}; networks.next(); pictures.check() }
		workers.run()
		there = true
		repeat(2) { run() }
		assertEquals(listOf(2, 2), all(loaded))
		assertEquals(listOf("b: picture 2", "c: picture 2"), all(shown).map { it.toString() }.sorted())
		networks.next()
		pictures.check()
		run()
		assertEquals("all is there", listOf<Any>(), all(loaded) + all(shown))
	}

	@Test fun severalPlacesShareOnePicture() {
		pictures.want(a, 1)
		pictures.want(b, 1)
		run()
		assertEquals(listOf(1), loaded)
		assertEquals(setOf("a: picture 1", "b: picture 1"), shown.toSet())
	}

	@Test fun onlySoManyAreKept() {
		for(n in listOf(3, 4, 3, 5)) { pictures.want(a, n); run() } // 4 is the one that was not shown for longest
		assertEquals(listOf(3, 4, 5), loaded)
		assertEquals("picture 3", pictures.want(a, 3))
		assertEquals("picture 5", pictures.want(a, 5))
		assertNull(pictures.want(a, 4))
	}

	@Test fun coversAreTheSameIfTheyLookTheSame() {
		fun link(name: String, key: Int = 1) = Link(ByteArray(32) { key.toByte() }, 1000, 1024, 1, 1, name)
		assertEquals("in each list anew", Cover(link("a.jpg"), 100), Cover(link("b.jpg"), 100))
		assertEquals(Cover(link("a.jpg"), 100).hashCode(), Cover(link("b.jpg"), 100).hashCode())
		assertNotEquals("the screen was turned", Cover(link("a.jpg"), 100), Cover(link("a.jpg"), 200))
		assertNotEquals(Cover(link("a.jpg"), 100), Cover(link("a.jpg", 2), 100))
	}

	/** Review 6494337964: the colours did not come back with a cover that had been away. */
	@Test fun theFirstCoverGivesALibraryItsColours() {
		fun cover(key: Int) = Link(ByteArray(32) { key.toByte() }, 1000, 1024, 1, 1, "$key.jpg")
		val colours = FirstCover<String> { shown.add(it ?: "none") }
		fun gives(vararg now: String) { assertEquals(now.toList(), shown); shown.clear() }
		colours.arrived(cover(1), "early") // before there is a list
		gives()
		colours.list(cover(1))
		colours.arrived(cover(2), "two")
		colours.arrived(null, null)
		gives()
		repeat(2) { colours.arrived(cover(1), "one") }
		gives("one")
		// A newer list without covers, and one with the same as before
		colours.list(null)
		gives("none")
		colours.list(cover(1))
		colours.arrived(cover(1), "one")
		gives("one")
		// Review 6496383331: it cannot be had in another size, when the screen is turned. It is still the same cover.
		colours.arrived(cover(1), null)
		gives()
		// Another one: until it is there, the colours stay.
		colours.list(cover(2))
		colours.arrived(cover(1), "one")
		gives()
		colours.arrived(cover(2), "two")
		gives("two")
		// This one cannot be had, and then it can.
		colours.list(cover(3))
		gives()
		colours.arrived(cover(3), null)
		colours.arrived(cover(3), "three")
		gives("none", "three")
	}

	@Test fun nothingHappensAfterTheEnd() {
		val closed = Pictures<Place, Int, String>({ throw RejectedExecutionException() }, screen, networks, 10, { 1 }, { "" }) { _, _ -> }
		assertNull(closed.want(a, 1))
	}
}
