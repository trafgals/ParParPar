package io.github.trafgals.dmid.core

import java.util.concurrent.Executor
import java.util.concurrent.RejectedExecutionException

/** A cover in the size in which it is shown. Every place that has the same cover has a [link] object of its own. */
class Cover(val link: Link, val width: Int) {
	override fun equals(other: Any?) = other is Cover && other.width == width && other.link.id == link.id
	override fun hashCode() = 31 * link.id.hashCode() + width
}

/**
 * Which cover the colours behind a library come from: the first that it has. [show] gets the picture of that one once,
 * or null if there is none. Then the usual colours are the right ones, and not those of the last film.
 */
class FirstCover<T : Any>(private val show: (T?) -> Unit) {
	private var first: Link? = null
	private var shown: String? = null

	/** The list is there, or a newer one. */
	fun list(first: Link?) {
		this.first = first
		if(first == null) none()
	}
	/** The picture of any cover is there, or null if it cannot be had. */
	fun arrived(cover: Link?, picture: T?) {
		// When the screen is turned, covers are loaded again in another size. If that fails, the colours are still right.
		if(cover == null || cover.id != first?.id || cover.id == shown) return
		if(picture == null) return none()
		shown = cover.id
		show(picture)
	}
	private fun none() {
		shown = null // it may still come
		show(null)
	}
}

/**
 * Loads pictures for places on the screen that are used again for another picture while the viewer scrolls, and
 * keeps those that were shown last. A [K] stands for all that makes a picture what it is, its size included.
 * [size] says how much room one takes up, and [room] how much there is for all.
 *
 * [load] runs on [workers]. Everything else runs on the thread of [screen], where the functions have to be called
 * too. Workers never ask a place what it shows, because it may only be used there.
 */
class Pictures<P : Any, K : Any, T : Any>(
	private val workers: Executor, private val screen: Executor, private val room: Int, private val size: (T) -> Int,
	private val load: (K) -> T?, private val show: (P, T?) -> Unit
) {
	private val known = LinkedHashMap<K, T>(16, 0.75f, true)
	private var used = 0
	private val wanted = HashMap<P, K>()
	/** What is being loaded, and whether a place has asked for it since that began. */
	private val loading = HashMap<K, Boolean>()

	/**
	 * From now on [place] is for picture [key]. Returns the picture if it is there already. If not, [show] gets it
	 * later, or null if it cannot be had.
	 */
	fun want(place: P, key: K): T? {
		known[key]?.let {
			forget(place)
			return it
		}
		if(synchronized(this) { wanted[place] = key; loading.put(key, key in loading) == null }) start(key)
		return null
	}
	private fun start(key: K) = try { workers.execute { get(key) } } catch(e: RejectedExecutionException) { /* closed */ }

	/** [place] needs nothing that is not there yet. */
	fun forget(place: P) { synchronized(this) { wanted.remove(place) } }

	private fun get(key: K) {
		// It may have been scrolled past in the meantime.
		if(synchronized(this) { (key !in wanted.values).also { if(it) loading.remove(key) else loading[key] = false } }) return
		// No picture is worth ending the app for, whatever is wrong with it.
		val picture = try { load(key) } catch(e: Throwable) { null }
		screen.execute {
			if(picture != null) keep(key, picture)
			// Someone who came later may be luckier: perhaps it only failed because the screen was off for a moment.
			val again = synchronized(this) { (loading.remove(key) == true && picture == null && key in wanted.values).also { if(it) loading[key] = false } }
			if(again) start(key)
			else for(place in synchronized(this) { wanted.filterValues { it == key }.keys.toList().onEach { wanted.remove(it) } }) show(place, picture)
		}
	}

	private fun keep(key: K, picture: T) {
		known.put(key, picture)?.let { used -= size(it) }
		used += size(picture)
		val oldest = known.entries.iterator()
		while(used > room && known.size > 1) {
			used -= size(oldest.next().value)
			oldest.remove()
		}
	}
}
