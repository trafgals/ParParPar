package io.github.trafgals.dmid.core

import java.io.Closeable
import java.io.File
import java.io.IOException
import java.util.concurrent.CancellationException
import java.util.concurrent.ExecutionException
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.TimeUnit
import java.util.concurrent.TimeoutException
import kotlin.math.max

/**
 * Keeps a [diary] in a [file], and decides when to tell the other devices. Notes stay on Usenet for good, so there is one
 * when somebody has stopped watching, not for every minute. The same as lib/dmid/keeper.js. [onchange] is called after
 * every change, on any thread. [quiet] is how long to wait after somebody has stopped: they may go on at once. [apart] is
 * the time between two notes. Both are in milliseconds. Files that share their upload with others are not noted: other
 * devices could not open them.
 */
class Keeper(private val file: File, private val line: Line, private val log: (String, Throwable?) -> Unit = { _, _ -> }, private val quiet: Long = 10_000, private val apart: Long = 60_000, private val onchange: () -> Unit = {}) : Closeable {
	private val hands = Executors.newScheduledThreadPool(1) { Thread(it, "notes").apply { isDaemon = true } }
	private val pen = Executors.newScheduledThreadPool(1) { Thread(it, "diary").apply { isDaemon = true } } // does not wait for a slow server
	private var timer: ScheduledFuture<*>? = null
	private var saving: ScheduledFuture<*>? = null
	private var posted = -apart
	private var looked: Long? = null
	private var cannotPost = false
	val diary: Diary

	/** What is wrong with the notes, in words for the user, or null. */
	@Volatile var problem: String? = null
		private set
	/** How often news came from other devices, so that others are there. */
	@Volatile var heard = 0
		private set
	/** Whether the other devices do not know everything yet, and can be told. */
	@Volatile var due = false
		private set

	init {
		val saved = try { if(file.exists()) file.readText() else null } catch(e: IOException) {
			// Better to begin again than not at all.
			log("Could not read ${file.name}", e)
			null
		}
		diary = Diary(saved) {
			synchronized(this) { if(saving == null) saving = pen.schedule(::save, 500, TimeUnit.MILLISECONDS) }
			onchange()
		}
	}

	private val writing = Any()
	private fun save() = synchronized(writing) { // one after the other, or an earlier state could be the one that stays
		synchronized(this) { saving = null }
		try { file.replace(true) { it.write(diary.toString().toByteArray()) } } catch(e: IOException) { log("Could not write ${file.name}", e) }
	}
	/** Writes down now what there is to write, and returns when it is there. */
	fun flush() { if(synchronized(this) { saving }?.cancel(false) == true) save() else synchronized(writing) {} }

	private fun shared(what: Opened) = (what.link as? Link)?.shared == true
	/** Does [work], and says whether it changed anything. */
	private fun <T> tell(work: () -> T): Pair<T, Boolean> {
		val before = diary.own; val result = work()
		return Pair(result, (diary.own != before).also { if(it && diary.link != null && !cannotPost) due = true })
	}
	fun opened(what: Opened) { if(!shared(what) && tell { diary.opened(what) }.second) soon(quiet) }
	/** [over]: whether they have stopped watching. See [Diary.watched]. */
	fun watched(what: Opened, at: Double, duration: Double, over: Boolean): Entry? {
		if(shared(what)) return null
		val entry = tell { diary.watched(what, at, duration) }.first
		synchronized(this) {
			if(over && due) soon(quiet)
			// Somebody has gone on after a pause.
			else if(!over && problem == null) timer = timer?.let { it.cancel(false); null }
		}
		return entry
	}
	/** What comes after something that was watched to the end. See [Diary.upNext]. */
	fun upNext(what: Opened) { if(!shared(what) && tell { diary.upNext(what) }.second) soon(quiet) }
	/** See [Diary.recall]. All of it is written down when this returns. */
	fun recall(all: List<Triple<Opened, Double, Double>>) {
		if(tell { diary.recall(all.filter { !shared(it.first) }) }.second) soon(quiet)
		flush()
	}
	/**
	 * Sends something to the user's TV: returns when the note is there, and throws what is wrong. If that was only the
	 * connection, it is tried again later. See [Diary.send].
	 */
	fun send(what: Opened) {
		if(shared(what)) throw IOException("This file has no link of its own")
		fun alone() { if(diary.link == null) throw IOException("This phone is not connected with your TV") }
		alone()
		val use = line.take() ?: throw IOException("No news server is set up")
		again() // somebody is waiting for it, so a refusal of earlier does not count
		tell { diary.send(what) }
		val told = with(use) { diary.sync(it) }.told
		alone() // somebody may have disconnected it in the meantime
		if(!told) throw IOException(problem ?: "It could not be sent. Try again in a moment")
	}
	fun remove(id: String) { if(tell { diary.remove(id) }.second) soon(quiet) }

	/** [link] is that of other devices, or a new one. Null: this one keeps to itself from now on. */
	fun connect(link: SyncLink?) {
		again()
		due = link != null
		diary.connect(link)
	}
	/** Connects with other devices. Takes a moment, and throws what is wrong. See [Diary.meet]. */
	fun meet(link: SyncLink) {
		again()
		with(line.take() ?: throw IOException("No news server is set up")) { diary.meet(link, it) }
	}
	/** Tries again what the news server has refused: the settings may be others now. */
	@Synchronized fun again() {
		timer?.cancel(false)
		timer = null
		problem = null
		cannotPost = false
		looked = null
	}

	/** The app goes out of sight, and nobody knows how long it will be there. */
	fun hurry() {
		flush()
		if(due) soon(1000)
	}
	@Synchronized private fun soon(ms: Long) {
		if(diary.link == null) return
		timer?.cancel(false)
		timer = hands.schedule({ try { sync() } catch(e: Exception) { /* it is in `problem` */ } }, max(ms, posted + apart - now()), TimeUnit.MILLISECONDS)
	}

	/** Reads and posts notes. Throws what is wrong. */
	fun sync(wanted: () -> Boolean = { true }) {
		synchronized(this) {
			timer?.cancel(false)
			timer = null
		}
		if(diary.link == null) return
		with(line.take() ?: return, wanted) { diary.sync(it) }
	}
	private fun with(use: Line.Use, wanted: () -> Boolean = { true }, work: (Diary.Way) -> Diary.Result): Diary.Result = use.use {
		val post = synchronized(this) { looked = now(); !cannotPost }; val before = diary.own
		try {
			val result = work(Diary.Way(use.pool, if(post) SENDER else null, wanted = wanted))
			synchronized(this) {
				if(result.changed) heard++ // so another device is there
				if(result.posted > 0) posted = now()
				if(post) problem = null
				if(diary.own == before) due = false
			}
			result
		} catch(e: CancellationException) { throw e } catch(e: IOException) {
			log("Notes to other devices", e)
			synchronized(this) {
				problem = e.message ?: e.toString()
				// An account that may not post never will, but can still read.
				if(post && (e as? NntpException)?.kind in listOf(NntpException.Kind.DENIED, NntpException.Kind.AUTH)) {
					cannotPost = true
					due = false
				}
				soon(AGAIN)
			}
			throw e
		} finally { onchange() }
	}
	/** Looks for news from other devices, but not all the time. Does not wait for it. */
	@Synchronized fun look() {
		if(diary.link == null || looked?.let { now() - it < LOOK } == true) return
		looked = now()
		soon(0)
	}

	/** Tells the other devices what they do not know yet, if that does not take long, and writes everything down. */
	override fun close() {
		flush()
		if(due) try { hands.submit { sync() }.get(LAST, TimeUnit.MILLISECONDS) } catch(e: ExecutionException) { /* it is in `problem` */ } catch(e: TimeoutException) { log("Notes to other devices", e) }
		hands.shutdownNow()
		flush()
		pen.shutdownNow()
	}

	private companion object {
		const val AGAIN = 5 * 60_000L // after a problem
		const val LAST = 8_000L // for the last note
		const val LOOK = 60_000L // between two looks for notes of other devices
		const val SENDER = "dmid <poster@dmid.invalid>"
	}
}
