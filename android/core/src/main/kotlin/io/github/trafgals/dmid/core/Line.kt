package io.github.trafgals.dmid.core

import java.io.Closeable
import kotlin.concurrent.thread

/**
 * The connections to the news server, shared by everyone who needs them, because an account only allows so many: who
 * watches, uploads and downloads. They are opened as they are needed, and closed [linger] milliseconds after the last
 * one has gone, so that the next one can go on with them. [server] says which one it is now, null if there is none yet.
 */
class Line(private val linger: Long = 5000, private val timeout: Int = 20000, private val server: () -> Server?) {
	private var pool: Pool? = null
	private var users = 0 // of that one
	private var changes = 0

	/** The connections, for one of them. Everyone gets an object of their own. */
	inner class Use internal constructor(val pool: Pool) : Closeable {
		private var closed = false

		/** Does not wait for anything, so any thread may do it. */
		override fun close() {
			synchronized(this@Line) {
				if(closed) return
				closed = true
				if(pool === this@Line.pool && --users == 0) leave(pool, ++changes)
			}
		}
	}

	private fun leave(old: Pool, change: Int) = inBackground {
		Thread.sleep(linger)
		synchronized(this) {
			if(changes != change) return@inBackground
			pool = null
		}
		old.close()
	}
	// Closing an encrypted connection sends something, which not every thread may do.
	private fun inBackground(work: () -> Unit) { thread(isDaemon = true, name = "dmid", block = work) }

	/** Null if there is no server yet. */
	@Synchronized fun take(): Use? {
		// If it has rejected the login, it would only say so again. Perhaps that is right now.
		if(pool?.hopeful == false) renew()
		pool?.retry() // whoever comes now may find a server that could not be reached a moment ago
		val now = pool ?: Pool(server() ?: return null, timeout).also { pool = it }
		users++
		changes++
		return Use(now)
	}

	/** The phone has another network now. Requests are repeated over that. */
	fun reset() { synchronized(this) { pool }?.reset() }
	/** The server may be reached again. Nobody waits any longer before the next try. */
	fun retry() { synchronized(this) { pool }?.retry() }

	/** There are other settings now. For everyone who still uses the old ones it is over, with a CLOSED [NntpException]. */
	@Synchronized fun renew() {
		val old = pool ?: return
		pool = null
		users = 0
		changes++
		inBackground { old.close() }
	}
}
