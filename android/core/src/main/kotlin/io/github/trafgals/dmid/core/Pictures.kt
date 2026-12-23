package io.github.trafgals.dmid.core

import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executor

/**
 * Loads pictures for places on the screen that are used again for another picture while the viewer
 * scrolls. [load] runs on [workers], [show] on [screen]: the place is null if it shows something else
 * by then. Workers never ask a place what it shows, because it may only be used on the screen's thread.
 */
class Pictures<P : Any, T : Any>(
	private val workers: Executor, private val screen: Executor, private val load: (Int) -> T?, private val show: (Int, T, P?) -> Unit
) {
	private val wanted = ConcurrentHashMap<P, Int>()

	/** From now on [place] is for picture [n]. */
	fun want(place: P, n: Int) {
		wanted[place] = n
		workers.execute {
			if(wanted[place] != n) return@execute // scrolled past in the meantime
			val picture = load(n) ?: return@execute
			screen.execute { show(n, picture, place.takeIf { wanted[it] == n }) }
		}
	}

	/** [place] needs nothing that is not there yet. */
	fun forget(place: P) { wanted.remove(place) }
}
