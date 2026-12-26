package io.github.trafgals.dmid.core

import io.github.trafgals.dmid.core.Transfer.State
import java.io.File
import java.io.IOException
import java.util.Collections
import java.util.Random
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong
import org.junit.Assert.assertArrayEquals

/** Stands in for the phone, with files as places. */
internal class TestPhone(val mock: Mock, private val times: Times = Times(retry = 5, visible = listOf(5, 10), outage = 10000), private val again: Long = 100) : Phone {
	var server: Server? = mock.server()
	override val line = Line(50, 2000) { server }
	var group: String? = "alt.binaries.test"
	override val posting get() = Posting(listOf(group ?: throw IOException("There is no newsgroup")), "a@b.invalid")
	/** What comes from here on in a file is not read before this changes, except for the samples that show whether it is still the same. */
	@Volatile var hold = Long.MAX_VALUE
	/** Is told what is about to be opened. */
	@Volatile var onopen: (String) -> Unit = {}
	override fun open(place: String): Source {
		onopen(place)
		if(!File(place).exists()) throw GoneException("$place is not there")
		val file = FileSource(File(place))
		return object : Source by file {
			override fun read(at: Long, to: ByteArray, offset: Int, count: Int): Int {
				while(at >= hold && count > 4096) Thread.sleep(5)
				return file.read(at, to, offset, count)
			}
		}
	}
	var full = false
	override fun save(place: String): Target = if(full) throw IOException("write failed: ENOSPC (No space left on device)") else FileTarget(File(place))
	val saved = Collections.synchronizedList(ArrayList<String>())
	override fun saved(place: String) { saved.add(place) }
	override fun discard(place: String) { File(place).delete() }
	/** What the phone makes. */
	var made: (File, () -> Boolean) -> Made? = { _, _ -> null }
	val shrunk = AtomicInteger()
	/** Whether still pictures were wanted, each time. */
	val pictured = Collections.synchronizedList(ArrayList<Boolean>())
	override fun shrink(place: String, sizes: List<Int>, stills: Boolean, folder: File, wanted: () -> Boolean, progress: (Double) -> Unit): Made? {
		shrunk.incrementAndGet()
		pictured.add(stills)
		progress(.5)
		return made(folder, wanted)
	}
	fun small(folder: File): Made {
		File(folder, "480.mp4").writeBytes(random(200_000))
		File(folder, "stills").writeBytes(random(3000))
		return Made(1920, 1080, 20.0, listOf(Made.Clip("480.mp4", 854, 480, 20.0)), Made.Album("stills", 10, 240, 136, listOf(1000, 2000)))
	}

	val folder = File(mock.dir, "list")
	val problems = ArrayList<Throwable?>()
	/** How many days later it is on the phone. */
	@Volatile var later = 0.0
	private val last = AtomicLong()
	/** Never the same twice, so that one can see what came first. */
	fun clock() = last.updateAndGet { maxOf(it + 1, System.currentTimeMillis()) } + (later * 86_400_000).toLong()
	fun begin(open: Boolean = true) = Transfers(folder, this, times, again, ::clock) { _, e -> synchronized(problems) { problems.add(e) } }.also { it.open = open }
	fun file(name: String, size: Int) = File(mock.dir, name).apply { writeBytes(random(size)) }
	fun random(size: Int) = ByteArray(size).also { Random(size.toLong()).nextBytes(it) }
	fun checkWith(link: Link, data: ByteArray) {
		val read = File(mock.dir, "read")
		mock.tell("read" to mapOf("link" to link.canonical(), "to" to read.path))
		assertArrayEquals(data, read.readBytes())
	}
	/** What is kept for those in the list, as paths. */
	fun kept() = folder.walk().filter { it.isFile && it.parentFile != folder }.map { it.relativeTo(folder).invariantSeparatorsPath }.toSet()
}
internal fun withPhone(times: Times? = null, again: Long = 100, work: (TestPhone) -> Unit) = Mock().use { mock -> work(if(times == null) TestPhone(mock) else TestPhone(mock, times, again)) }

/** Waits for something. [state]: what to say about it if it does not happen. */
internal fun until(what: String, state: () -> Any? = { null }, check: () -> Boolean) {
	val end = now() + 15000
	while(!check()) {
		if(now() > end) throw AssertionError("gave up waiting until $what" + (state()?.let { ", now: $it" } ?: ""))
		Thread.sleep(5)
	}
}
internal operator fun Transfers.get(id: Long) = all.first { it.id == id }
internal fun Transfers.wait(id: Long, state: State) = until("$id is $state", { this[id].run { "${this.state}, $problem" } }) { this[id].state == state }.let { this[id] }
