package io.github.trafgals.dmid

import android.app.Activity
import android.app.Application
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.util.Log
import io.github.trafgals.dmid.core.AnyLink
import io.github.trafgals.dmid.core.Backdrop
import io.github.trafgals.dmid.core.Folders
import io.github.trafgals.dmid.core.Keeper
import io.github.trafgals.dmid.core.Library
import io.github.trafgals.dmid.core.LibraryFile
import io.github.trafgals.dmid.core.LibraryLink
import io.github.trafgals.dmid.core.Line
import io.github.trafgals.dmid.core.Link
import io.github.trafgals.dmid.core.Networks
import io.github.trafgals.dmid.core.Opened
import io.github.trafgals.dmid.core.Pool
import io.github.trafgals.dmid.core.Shelves
import io.github.trafgals.dmid.core.Transfers
import java.io.File
import java.io.IOException
import java.util.concurrent.CancellationException
import java.util.concurrent.CountDownLatch
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors

/** What all screens have in common, and what goes on without any of them. */
class App : Application() {
	lateinit var store: Store private set
	/** The connections to the news server. */
	lateinit var line: Line private set
	lateinit var files: Files private set
	lateinit var transfers: Transfers private set
	lateinit var posters: Posters private set
	/** What was watched, here and on the user's other devices. */
	lateinit var keeper: Keeper private set
	/** Goes up when that has changed. */
	var watched = 0
		private set
	/** What other apps see of libraries, and whether that can be asked: they can wake this app, and do not wait until it is up. See [LibrariesProvider]. */
	lateinit var shelves: Shelves private set
	val ready = CountDownLatch(1)
	lateinit var news: News private set
	lateinit var music: Music private set
	lateinit var host: Host private set
	val main = Handler(Looper.getMainLooper())
	/** For what may take a moment, but not long. */
	val work: ExecutorService = Executors.newFixedThreadPool(2) { Thread(it, "work").apply { isDaemon = true } }

	/** The library that was shown last, for the films that come next in it: its [AnyLink.id] and what is in it. */
	var library: Pair<String, Library>? = null
		set(new) {
			field = new
			lookedAt = SystemClock.elapsedRealtime()
		}
	private var lookedAt = 0L
	/** Whether [library] may have been published again since. Then it is worth a look. */
	val aged get() = SystemClock.elapsedRealtime() - lookedAt > 60_000
	/** What could be played with the file that was opened last, if that was in a folder of a library, in the order of the screen. */
	var beside = Folders.Beside.NONE
	/** What comes after a file: in its library, or in the folder that it was opened from. */
	fun after(link: Link, library: Library?): LibraryFile? = library?.next(link.id) ?: beside.after(link)

	/** The colours of the last screen, with which the next one begins. */
	var backdrop = Backdrop.PLAIN

	/** Whether one of the screens can be seen, and whether somebody watches a film or listens to music. */
	var visible = false
		private set
	val watching get() = film || music.playing
	private var film = false
	/** Whether there is a network, and whether it costs by the amount of data. */
	var online = false
		private set
	var metered = false
		private set
	/** For what failed for want of one. [watchers] are told when there is another. */
	val networks = Networks()
	/** Whether uploads and downloads may use the network that there is. */
	val allowed get() = online && (!metered || store.mobile)

	/** Told on the main thread when a transfer or the network has changed. */
	val watchers = LinkedHashSet<() -> Unit>()
	fun changed() {
		host.update()
		watchers.toList().forEach { it() }
	}

	override fun onCreate() {
		super.onCreate()
		store = Store(this)
		line = Line { store.server }
		files = Files(this)
		posters = Posters(this)
		transfers = Transfers(File(filesDir, "transfers"), files) { what, e -> Log.w("dmid", what, e) }
		keeper = Keeper(File(filesDir, "watched"), line, { what, e -> Log.w("dmid", what, e) }) {
			main.post {
				watched++
				changed()
			}
		}
		if(!store.recalled) {
			// Earlier versions knew all of this too, but nothing of other devices.
			keeper.recall(store.recent.map { link -> Triple(Opened(link, store.title(link)), (link as? Link)?.let(store::position).let { (it ?: 0) / 1000.0 }, (link as? Link)?.let(store::duration).let { (it ?: 0) / 1000.0 }) })
			store.recalled = true
		}
		shelves = Shelves(line, store::title, store::revision) { link, new -> store.setRevision(link, new.revision) }
		shelves.links = store.shown
		ready.countDown()
		news = News(this)
		music = Music(this)
		host = Host(this)
		transfers.onchange = { main.post { changed() } }
		val pictures = (store.recent + keeper.diary.list().mapNotNull { it.link }).map { Posters.name(it) } + transfers.all.map { Posters.name(it.place) }
		work.execute { posters.only(pictures.toSet()) }
		getSystemService(ConnectivityManager::class.java).registerDefaultNetworkCallback(network, main)
		registerActivityLifecycleCallbacks(screens)
	}

	/** Whether other apps can see a library, and whether they shall. */
	fun isShown(link: LibraryLink) = store.shown.any { it.id == link.id }
	fun show(link: LibraryLink, on: Boolean) {
		if(on == isShown(link)) return
		store.shown = store.shown.filter { it.id != link.id } + if(on) listOf(link) else listOf()
		shelves.links = store.shown
		LibrariesProvider.changed(this)
	}

	/** There are other settings for the news server. */
	fun serverChanged() {
		LibrariesProvider.changed(this)
		line.renew()
		transfers.wake(login = true)
		keeper.again()
		posters.retry()
		if(music.problem != null || music.playing) music.again(begin = false)
		if(keeper.diary.link != null) keeper.look()
	}

	/**
	 * What is around a file in its [folder] in a library, if nobody has looked at that folder since the app has begun: the
	 * phone may have ended it in the meantime. For a thread of its own. Null if that cannot be found out now.
	 */
	fun around(link: Link, folder: String, from: LibraryLink, pool: Pool, wanted: () -> Boolean): Folders.Beside? = try {
		val known = library?.takeIf { it.first == from.id }?.second
		val folders = known?.folders ?: Library.fetch(from, pool, store.revision(from), known, wanted).folders
		if(folders == null) null else Folders.Beside.around(link, folders, folder, getString(R.string.folder), getString(R.string.file), pool, wanted)
	} catch(e: IOException) { null } catch(e: CancellationException) { null }

	/** Where to go on with a film, in milliseconds: where somebody has stopped last, on this phone or on another device. */
	fun position(link: Link): Long {
		val there = keeper.diary.get(link.short) ?: return store.position(link)
		return if(there.time > store.stopped(link)) there.at * 1000 else store.position(link)
	}
	/** How much of it was watched, from 0 to 1. */
	fun share(link: Link): Float = keeper.diary.get(link.short)?.share ?: store.watched(link)
	/** Where something was found: the library with this [AnyLink.short]. */
	fun libraryOf(from: String?): LibraryLink? = from?.let { keeper.diary.get(it) }?.link as? LibraryLink
	/** Takes something off the lists of this app, on the other devices too. */
	fun forget(link: AnyLink) {
		if(link is LibraryLink) show(link, false)
		store.remove(link)
		keeper.remove(link.short)
		posters.remove(Posters.name(link))
		changed()
	}

	private val network = object : ConnectivityManager.NetworkCallback() {
		private var current: Network? = null
		private var checked = false
		override fun onCapabilitiesChanged(network: Network, can: NetworkCapabilities) {
			val new = current != network
			// Connections over the previous network are dead, but would take a while to notice.
			if(new && current != null) line.reset()
			// The phone finds out by itself whether a network leads anywhere. That may be a moment after it is there, or much later.
			val valid = can.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED); val better = new || (valid && !checked)
			checked = valid
			val before = Pair(online, metered)
			current = network
			online = true
			metered = !can.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_METERED)
			if(better) {
				line.retry()
				networks.next()
				posters.retry()
				transfers.wake()
				if(visible) news.look(false) // only once a day
			}
			if(better || before != Pair(online, metered)) changed()
		}
		override fun onLost(network: Network) {
			online = false
			checked = false
			changed()
		}
	}

	private val screens = object : ActivityLifecycleCallbacks {
		private val started = ArrayList<Activity>()
		private fun count() {
			val before = visible
			visible = started.isNotEmpty()
			film = started.any { it is PlayerActivity }
			changed()
			if(visible == before) return
			// The film that is left has to say first how far it was.
			if(!visible) main.post { if(!visible) work.execute(keeper::hurry) }
			else {
				keeper.look()
				news.look(false)
			}
		}
		override fun onActivityStarted(a: Activity) {
			started.add(a)
			count()
		}
		override fun onActivityStopped(a: Activity) {
			started.remove(a)
			count()
		}
		override fun onActivityCreated(a: Activity, state: Bundle?) {}
		override fun onActivityResumed(a: Activity) {}
		override fun onActivityPaused(a: Activity) {}
		override fun onActivitySaveInstanceState(a: Activity, state: Bundle) {}
		override fun onActivityDestroyed(a: Activity) {}
	}
}

val Activity.app get() = application as App
