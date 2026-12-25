package io.github.trafgals.dmid

import android.app.Activity
import android.app.Application
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.util.Log
import io.github.trafgals.dmid.core.Backdrop
import io.github.trafgals.dmid.core.Line
import io.github.trafgals.dmid.core.Networks
import io.github.trafgals.dmid.core.Transfers
import java.io.File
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
	lateinit var host: Host private set
	val main = Handler(Looper.getMainLooper())
	/** For what may take a moment, but not long. */
	val work: ExecutorService = Executors.newFixedThreadPool(2) { Thread(it, "work").apply { isDaemon = true } }

	/** The colours of the last screen, with which the next one begins. */
	var backdrop = Backdrop.PLAIN

	/** Whether one of the screens can be seen, and whether that is a film. */
	var visible = false
		private set
	var watching = false
		private set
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
		host = Host(this)
		transfers.onchange = { main.post { changed() } }
		val pictures = store.recent.map { Posters.name(it) } + transfers.all.map { Posters.name(it.place) }
		work.execute { posters.only(pictures.toSet()) }
		getSystemService(ConnectivityManager::class.java).registerDefaultNetworkCallback(network, main)
		registerActivityLifecycleCallbacks(screens)
	}

	/** There are other settings for the news server. */
	fun serverChanged() {
		line.renew()
		transfers.wake(login = true)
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
				transfers.wake()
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
			visible = started.isNotEmpty()
			watching = started.any { it is PlayerActivity }
			changed()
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
