package io.github.trafgals.dmid.core

import java.io.Closeable
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.io.OutputStream
import java.util.concurrent.CancellationException
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.ScheduledThreadPoolExecutor
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import kotlin.concurrent.thread
import org.json.JSONArray
import org.json.JSONException
import org.json.JSONObject

/** What [Transfers] needs from the phone. All of it is called by threads of its own, and may take its time. */
interface Phone {
	val line: Line
	/** Where uploads are posted to, and as whom. */
	val posting: Posting
	/** Opens a file to upload. An [IOException] says why that does not work, a [GoneException] that it never will. */
	fun open(place: String): Source
	/** Opens the file that a download goes to. Exceptions: see [open]. */
	fun save(place: String): Target
	/** All of a download is there. This can come twice. */
	fun saved(place: String)
	/** Deletes what there is of a download that nobody wants any more. */
	fun discard(place: String)
	/**
	 * Makes smaller versions of a video and still pictures of it, as files in [folder]. Null if there is no need for them,
	 * because it is small enough already or no video at all. Ends with a [CancellationException] when [wanted] turns false.
	 */
	fun shrink(place: String, sizes: List<Int>, stills: Boolean, folder: File, wanted: () -> Boolean, progress: (Double) -> Unit): Made?
}

/** A file is not there any more, or it is another one now, or this app may not use it any more. */
class GoneException(message: String, cause: Throwable? = null) : IOException(message, cause)

/** What the phone has made from a video of this size and duration: files, all in one folder. */
class Made(val width: Int, val height: Int, val duration: Double, val versions: List<Clip>, val stills: Album?) {
	class Clip(val file: String, val width: Int, val height: Int, val duration: Double)
	class Album(val file: String, val every: Int, val width: Int, val height: Int, val sizes: List<Int>) {
		companion object {
			/** So many missing in a row are no accident. */
			private const val MOST = 20

			/**
			 * Writes [many] pictures one after the other, and returns the size of each. A busy phone sometimes gives up on one,
			 * and [picture] returns null. Then it is asked again, and if that does not help, the one before stands in: the
			 * others have to stay where they belong. At the end there can be fewer.
			 */
			fun write(many: Int, out: OutputStream, progress: (Double) -> Unit = {}, picture: (Int) -> ByteArray?): List<Int> {
				val sizes = ArrayList<Int>(); var before: ByteArray? = null; var missing = 0
				for(i in 0 until many) {
					val data = picture(i) ?: picture(i)
					if(data != null) {
						for(d in List(missing) { before ?: data } + data) {
							out.write(d)
							sizes.add(d.size)
						}
						missing = 0
						before = data
					} else if(++missing == MOST) break
					progress((i + 1.0) / many)
				}
				return sizes
			}
		}
	}

	internal fun keep(folder: File) = write(File(folder, LIST), JSONObject().put("width", width).put("height", height).put("duration", duration)
		.put("versions", JSONArray(versions.map { JSONObject().put("file", it.file).put("width", it.width).put("height", it.height).put("duration", it.duration) }))
		.put("stills", stills?.let { JSONObject().put("file", it.file).put("every", it.every).put("width", it.width).put("height", it.height).put("sizes", JSONArray(it.sizes)) }).toString())

	internal companion object {
		const val LIST = "made.json"
		/** What was made before, if it is all there. */
		fun kept(folder: File): Made? = try {
			val o = JSONObject(File(folder, LIST).readText())
			Made(o.getInt("width"), o.getInt("height"), o.getDouble("duration"),
				o.getJSONArray("versions").objects().map { Clip(it.getString("file"), it.getInt("width"), it.getInt("height"), it.getDouble("duration")) },
				o.optJSONObject("stills")?.let { s -> Album(s.getString("file"), s.getInt("every"), s.getInt("width"), s.getInt("height"), s.getJSONArray("sizes").let { a -> List(a.length(), a::getInt) }) })
				.takeIf { m -> (m.versions.map { it.file } + listOfNotNull(m.stills?.file)).all { File(folder, it).length() > 0 } }
		} catch(e: IOException) { null } catch(e: JSONException) { null }
	}
}

/** An upload or a download, as it is at one moment. */
class Transfer internal constructor(
	val id: Long, val upload: Boolean, val name: String, val size: Long, val place: String,
	/** For uploads it is known as soon as they have begun. */
	val link: Link?,
	val state: State,
	/** How much of it is done, from 0 to 1. */
	val share: Double,
	/** What it does at the moment. Null if nothing yet. */
	val phase: Phase?,
	/** Bytes per second, and how many seconds are left. 0 if nobody knows. */
	val speed: Long, val left: Long,
	/** What is wrong, and what helps against that. It goes on by itself, unless it is FAILED. */
	val problem: String?, val cure: Cure?,
	val small: Small?,
	/** How many bytes nobody can bring back. They read as zeros. */
	val lost: Long
) {
	enum class State { WAITING, WORKING, PAUSED, FAILED, DONE }
	/** RESTART: upload it from the beginning. CHOOSE: say again where the file is. SETTINGS: look at those for the server. ROOM: make some. */
	enum class Cure { RESTART, CHOOSE, SETTINGS, ROOM }
	/** The smaller versions of an upload. [names] is for example "480p". [problem] says why there are none. */
	class Small(val step: Step, val done: Double, val names: List<String>, val problem: String?)
	/** NEEDLESS: the video is small enough already. */
	enum class Step { WAITING, MAKING, SENDING, READY, NEEDLESS, FAILED }
}

/**
 * Uploads and downloads, one after the other: one of each at a time, because more would only share the line. The list is
 * kept in [folder], together with how far each of them is. Whatever happens to the app, they go on where they were.
 *
 * They only work while [open] is true: when they may is for the phone to say. For any number of threads.
 */
class Transfers(private val folder: File, private val phone: Phone, private val times: Times = Times(), private val again: Long = 15000,
		private val log: (String, Throwable?) -> Unit = { _, _ -> }) : Closeable {
	private class Job(val id: Long, val upload: Boolean, var name: String, var place: String) {
		var size = 0L
		var link: Link? = null
		var state = Transfer.State.WAITING
		var share = 0.0
		var problem: String? = null
		var cure: Transfer.Cure? = null
		var lost = 0L
		// Wishes for an upload
		var sizes = listOf<Int>()
		var stills = true
		var clean = false
		var repair = 0
		// How far it is
		var uploaded = false
		var fresh = false // what is left of an earlier try is about another file
		var step: Transfer.Step? = null
		var names = listOf<String>()
		var smallDone = 0.0
		var smallProblem: String? = null
		var tries = 0
		var after = 0L // when to try again
		var gone = false // somebody has removed it
		// Only while it is going on
		var phase: Phase? = null
		var trouble: String? = null
		var pace = Pace()

		fun shown(): Transfer {
			val working = state == Transfer.State.WORKING; val speed = if(working) pace.perSecond else 0
			return Transfer(id, upload, name, size, place, link, state, share, if(working) phase else null, speed, if(speed > 0) ((1 - share) * size / speed).toLong() else 0,
				if(working) trouble else problem, cure, step?.let { Transfer.Small(it, smallDone, names, smallProblem) }, lost)
		}
		fun json(): JSONObject = JSONObject().put("id", id).put("upload", upload).put("name", name).put("place", place).put("size", size).put("link", link?.canonical())
			.put("state", (if(state == Transfer.State.WORKING) Transfer.State.WAITING else state).name).put("share", share).put("problem", problem).put("cure", cure?.name).put("lost", lost)
			.put("sizes", JSONArray(sizes)).put("stills", stills).put("clean", clean).put("repair", repair).put("uploaded", uploaded).put("fresh", fresh).put("step", step?.name).put("smallDone", smallDone).put("names", JSONArray(names)).put("smallProblem", smallProblem)
	}

	private val lock = Any()
	private val jobs = ArrayList<Job>()
	private val running = HashMap<Boolean, Thread>() // upload -> what is going on in that direction
	private val working = HashSet<Job>()
	private var closed = false
	private var saving = false
	@Volatile private var saved = true
	private var telling = false
	private var noting = false
	private var timer: ScheduledFuture<*>? = null
	/** Does one thing after the other: what has to wait, and what has to do with files. */
	private val helper = ScheduledThreadPoolExecutor(1) { Thread(it, "dmid").apply { isDaemon = true } }.apply { executeExistingDelayedTasksAfterShutdownPolicy = false }

	/** Called by any thread after something has changed, but not all the time. */
	@Volatile var onchange: () -> Unit = {}
	/** Whether they may work. What is going on stops within seconds when it turns false, and waits. */
	var open = false
		get() = synchronized(lock) { field }
		set(now) = synchronized(lock) {
			field = now
			next()
		}

	/** All of them, the oldest first. */
	val all: List<Transfer> get() = synchronized(lock) { jobs.map { it.shown() } }
	/** Whether there is something that would go on if it may, now or after a while. */
	val busy: Boolean get() = synchronized(lock) { jobs.any { it.active } }
	private val Job.active get() = state == Transfer.State.WAITING || state == Transfer.State.WORKING

	init {
		folder.mkdirs()
		folder.listFiles { f -> f.name.endsWith(NEW) }?.forEach { it.delete() }
		load()
	}

	/**
	 * Adds the upload of a file. [sizes]: those of the smaller versions to make. [clean]: leave out where it was filmed.
	 * [repair]: how many repair articles there are for each [Shape.groupData] of the original.
	 */
	fun upload(place: String, name: String, size: Long, sizes: List<Int> = listOf(), stills: Boolean = true, clean: Boolean = false, repair: Int = Shape.ORIGINAL.groupRepair): Long = add(true, name, place) {
		it.size = size
		it.repair = repair
		it.sizes = sizes
		it.stills = stills
		it.clean = clean
		if(sizes.isNotEmpty()) it.step = Transfer.Step.WAITING
	}
	/** Adds a download. What is at that [place] is overwritten. */
	fun download(link: Link, name: String, place: String): Long = add(false, name, place) {
		it.size = link.length
		it.link = link
	}
	private fun add(upload: Boolean, name: String, place: String, set: (Job) -> Unit): Long = synchronized(lock) {
		val job = Job((jobs.maxOfOrNull { it.id } ?: 0) + 1, upload, name, place).also(set)
		jobs.add(job)
		changed()
		next()
		job.id
	}

	fun pause(id: Long) = change(id) { if(it.active) it.state = Transfer.State.PAUSED }
	/** Pauses all that is waiting or going on. */
	fun pause() = synchronized(lock) { jobs.filter { it.active }.forEach { pause(it.id) } }
	/**
	 * Goes on, or tries again, also only with the smaller versions of an upload that is done otherwise. [restart]: from
	 * the beginning, and so with another link. [place]: where the file is now.
	 */
	fun resume(id: Long, restart: Boolean = false, place: String? = null) = change(id) {
		if(it.state == Transfer.State.WORKING || (it.state == Transfer.State.DONE && it.step != Transfer.Step.FAILED)) return@change
		it.queue()
		it.tries = 0
		if(place != null) it.place = place
		if(it.step == Transfer.Step.FAILED) it.step = Transfer.Step.WAITING
		it.smallProblem = null
		if(restart && it.upload) {
			it.link = null
			it.uploaded = false
			it.share = 0.0
			if(it.sizes.isNotEmpty()) it.step = Transfer.Step.WAITING
			it.fresh = true
		}
	}
	private fun Job.queue(until: Long = 0) {
		state = Transfer.State.WAITING
		after = until
		if(until == 0L) problem = null
		cure = null
	}
	private fun change(id: Long, work: (Job) -> Unit) = synchronized(lock) {
		work(jobs.find { it.id == id } ?: return)
		changed()
		next()
	}
	/** Takes it off the list. What is not finished cannot go on after that. A file that has been saved stays. */
	fun remove(id: Long) = synchronized(lock) {
		val job = jobs.find { it.id == id } ?: return
		jobs.remove(job)
		job.gone = true
		changed()
		if(job !in working) clear(job) // else it is done when that has ended
	}
	/** Takes all uploads or all downloads off the list that are done. */
	fun tidy(upload: Boolean) = synchronized(lock) { jobs.filter { it.upload == upload && it.state == Transfer.State.DONE }.forEach { remove(it.id) } }
	/** Those that wait for the server try it again now: there is another network, or [login] is another one. */
	fun wake(login: Boolean = false) = synchronized(lock) {
		for(j in jobs) if(j.state == Transfer.State.WAITING || (login && j.state == Transfer.State.FAILED && j.cure == Transfer.Cure.SETTINGS)) j.queue()
		changed()
		next()
	}

	/** Stops everything, and returns when nothing is going on any more. */
	override fun close() {
		val threads = synchronized(lock) {
			closed = true
			timer?.cancel(false)
			running.values.toList()
		}
		threads.forEach { it.join() }
		helper.submit(::save).get() // after all that it still had to do
		helper.shutdownNow()
	}

	/** Starts what can go on. */
	private fun next() {
		if(closed || !open) return
		timer?.cancel(false)
		var soon = Long.MAX_VALUE; val now = System.currentTimeMillis()
		for(upload in listOf(true, false)) if(upload !in running) {
			val waiting = jobs.filter { it.upload == upload && it.state == Transfer.State.WAITING }
			val job = waiting.find { it.after <= now }
			if(job != null) run(job) else soon = minOf(soon, waiting.minOfOrNull { it.after } ?: soon)
		}
		if(soon < Long.MAX_VALUE) timer = helper.schedule({ synchronized(lock) { next() } }, soon - now + 50, TimeUnit.MILLISECONDS)
	}

	private fun run(job: Job) {
		job.state = Transfer.State.WORKING
		job.phase = null
		job.trouble = null
		job.problem = null
		job.pace = Pace()
		working.add(job)
		changed()
		val wanted = { synchronized(lock) { open && !closed && !job.gone && job.state == Transfer.State.WORKING } }
		running[job.upload] = thread(isDaemon = true, name = "dmid") {
			val problem = try {
				val line = phone.line.take() ?: throw NntpException(NntpException.Kind.AUTH, "There is no news server yet")
				line.use { if(job.upload) upload(job, it.pool, wanted) else download(job, it.pool, wanted) }
				null
			} catch(e: Throwable) { e }
			synchronized(lock) {
				running.remove(job.upload)
				working.remove(job)
				over(job, problem)
				changed()
				if(job.gone || job.state == Transfer.State.DONE) clear(job)
				next()
			}
		}
	}

	/** Decides how it goes on after its work has ended, because of a [problem] or without one. */
	private fun over(job: Job, problem: Throwable?) {
		if(problem == null) {
			job.state = Transfer.State.DONE
			job.share = 1.0
			return
		}
		if(job.state != Transfer.State.WORKING) return // it was paused
		if(problem is CancellationException) return job.queue()
		log(job.name, problem)
		val text = problem.message ?: problem.toString(); val kind = (problem as? NntpException)?.kind
		job.problem = text
		when {
			kind == NntpException.Kind.CLOSED -> job.queue() // the settings have changed
			// That passes, so do not give up.
			kind == NntpException.Kind.NETWORK || kind == NntpException.Kind.LIMIT -> job.queue(System.currentTimeMillis() + minOf(600_000, again shl minOf(6, job.tries++)))
			else -> {
				job.state = Transfer.State.FAILED
				job.cure = when {
					kind == NntpException.Kind.AUTH || kind == NntpException.Kind.DENIED -> Transfer.Cure.SETTINGS
					problem is UploadException && problem.kind == UploadException.Kind.CHANGED -> Transfer.Cure.RESTART
					problem is GoneException -> Transfer.Cure.CHOOSE
					generateSequence(problem) { it.cause }.any { "ENOSPC" in "${it.message}" || "No space left" in "${it.message}" } -> Transfer.Cure.ROOM
					else -> null
				}
			}
		}
	}

	private fun upload(job: Job, pool: Pool, wanted: () -> Boolean) {
		val own = own(job); val hands = Hands(wanted)
		if(synchronized(lock) { job.fresh.also { job.fresh = false } }) own.deleteRecursively()
		own.mkdirs()
		phone.open(job.place).use { file ->
			val source = if(job.clean) Mp4.clean(file) else file; val turn = AtomicInteger()
			val shape = Shape.ORIGINAL.run { Shape(chunkSize, groupData, job.repair) }
			val uploader = if(job.uploaded) null else Uploader(source, job.name, File(own, "original"), pool, phone.posting, shape, times, memory)
			if(uploader != null) synchronized(lock) {
				job.link = uploader.link
				job.size = source.length
				changed()
			}
			hands.run(2) {
				if(turn.getAndIncrement() > 0) small(job, source, pool, hands::going)
				else if(uploader != null) {
					uploader.upload(hands::going) { tell(job, it) }
					synchronized(lock) { job.uploaded = true; changed() }
				}
			}
		}
	}

	/** Makes the smaller versions and uploads them. If that does not work it is a pity, but the original is what matters. */
	private fun small(job: Job, source: Source, pool: Pool, wanted: () -> Boolean) {
		if(job.step == null || job.step == Transfer.Step.READY || job.step == Transfer.Step.NEEDLESS || job.step == Transfer.Step.FAILED) return
		val files = File(own(job), "small"); val journals = File(own(job), "sending"); val open = ArrayList<Source>()
		fun at(step: Transfer.Step, done: Double) = synchronized(lock) {
			val new = job.step != step
			job.step = step
			job.smallDone = done
			if(new) changed() else told()
		}
		fun source(file: String): Source = FileSource(File(files, file)).also { open.add(it) }
		try {
			val made = Made.kept(files) ?: run {
				files.deleteRecursively()
				files.mkdirs()
				at(Transfer.Step.MAKING, 0.0)
				phone.shrink(job.place, job.sizes, job.stills, files, wanted) { at(Transfer.Step.MAKING, it) }?.also { it.keep(files) } ?: return at(Transfer.Step.NEEDLESS, 1.0)
			}
			at(Transfer.Step.SENDING, 0.0)
			val stills = made.stills?.let { Pictured(it.every, it.width, it.height, it.sizes, source(it.file)) }
			SmallVersions(job.link!!, Video(made.width, made.height, made.duration, source), made.versions.map { Video(it.width, it.height, it.duration, source(it.file)) },
				stills, journals, pool, phone.posting, times, memory).upload(wanted) { at(Transfer.Step.SENDING, it.done.toDouble() / it.total) }
			synchronized(lock) {
				job.names = made.versions.map { "${minOf(it.width, it.height)}p" }
				at(Transfer.Step.READY, 1.0)
			}
		} catch(e: Exception) {
			// If the server is the problem, the original has it too.
			if(e is CancellationException || e is NntpException) throw e
			log(job.name, e)
			synchronized(lock) {
				job.smallProblem = e.message ?: e.toString()
				at(Transfer.Step.FAILED, 0.0)
			}
		} finally {
			open.forEach { it.close() }
			// They can be large.
			if(job.step in OVER) helper.execute { for(f in listOf(files, journals)) f.deleteRecursively() }
		}
	}

	private fun download(job: Job, pool: Pool, wanted: () -> Boolean) {
		val own = own(job).apply { mkdirs() }
		val lost = phone.save(job.place).use { Download(job.link!!, it, File(own, "download"), pool, times, memory).save(wanted) { p -> tell(job, p) } }
		phone.saved(job.place)
		synchronized(lock) { job.lost = lost.sumOf { it.last - it.first + 1 } }
	}

	private fun tell(job: Job, p: Progress) = synchronized(lock) {
		val done = p.done.toDouble() / maxOf(1, p.total)
		if(p.phase != job.phase) job.pace = Pace()
		job.phase = p.phase
		job.trouble = p.problem
		// Nothing is finished before all of it has been checked.
		job.share = if(p.phase == Phase.CHECKING) .97 + done * .02 else done * .97
		if(p.phase != Phase.CHECKING) job.pace.add((done * job.size).toLong())
		told()
	}

	// Two of an upload can go on together with a download, and somebody may be watching.
	private val memory get() = Runtime.getRuntime().maxMemory() / 10
	private fun own(job: Job) = File(folder, "${job.id}")
	/** Deletes what is only there so that it can go on. Not before the list says that it is over: then it would begin again. */
	private fun clear(job: Job) = helper.execute {
		if(!saved || !synchronized(lock) { job.gone || job.state == Transfer.State.DONE }) return@execute
		val own = own(job)
		if(!job.upload && job.state != Transfer.State.DONE) try {
			// Not if somebody has put another file in its place.
			if(phone.save(job.place).use { file -> file.length == 0L || Kept(job.link!!, file, File(own, "download")).run { !replaced && saved.any { it } } }) phone.discard(job.place)
		} catch(e: IOException) { log(job.name, e) }
		own.deleteRecursively()
	}

	/** Something is different now that has to be kept. */
	private fun changed() {
		if(!saving) {
			saving = true
			helper.execute(::save)
		}
		told()
	}
	/** Only how far something is. That is kept too, but not at once: a phone can end an app at any time without a word. */
	private fun told() {
		if(!noting) {
			noting = true
			helper.schedule({
				synchronized(lock) { noting = false }
				save()
			}, times.keep, TimeUnit.MILLISECONDS)
		}
		if(telling) return
		telling = true
		helper.schedule({
			synchronized(lock) { telling = false }
			onchange()
		}, 100, TimeUnit.MILLISECONDS)
	}

	private fun save() {
		val text = synchronized(lock) {
			saving = false
			JSONObject().put("transfers", JSONArray(jobs.map { it.json() })).toString()
		}
		saved = try { write(File(folder, LIST), text); true } catch(e: IOException) { log("the list of transfers", e); false }
	}
	private fun load() {
		val file = File(folder, LIST)
		if(file.exists()) try {
			for(o in JSONObject(file.readText()).getJSONArray("transfers").objects()) jobs.add(Job(o.getLong("id"), o.getBoolean("upload"), o.getString("name"), o.getString("place")).apply {
				size = o.getLong("size")
				link = o.text("link")?.let(Link::parse)
				state = Transfer.State.valueOf(o.getString("state"))
				share = o.getDouble("share")
				problem = o.text("problem")
				cure = o.text("cure")?.let { Transfer.Cure.valueOf(it) }
				lost = o.getLong("lost")
				sizes = o.getJSONArray("sizes").let { a -> List(a.length(), a::getInt) }
				stills = o.getBoolean("stills")
				clean = o.getBoolean("clean")
				repair = o.getInt("repair")
				uploaded = o.getBoolean("uploaded")
				fresh = o.getBoolean("fresh")
				step = o.text("step")?.let { Transfer.Step.valueOf(it) }
				smallDone = o.optDouble("smallDone", 0.0)
				names = o.getJSONArray("names").let { a -> List(a.length(), a::getString) }
				smallProblem = o.text("smallProblem")
			})
		} catch(e: Exception) {
			// Rather start empty than not at all. But it holds links, so it is kept.
			log("the list of transfers", e)
			jobs.clear()
			file.renameTo(File(folder, "$LIST.${System.currentTimeMillis()}.damaged"))
			return
		}
		folder.listFiles()?.filter { f -> f.isDirectory && f.name.toLongOrNull().let { id -> id != null && jobs.none { it.id == id && it.state != Transfer.State.DONE } } }?.forEach { it.deleteRecursively() }
	}
	private fun JSONObject.text(name: String) = if(isNull(name)) null else getString(name)

	/** How fast something is: from what was done in the last 20 seconds. */
	private class Pace {
		private val points = ArrayDeque<Pair<Long, Long>>()
		fun add(done: Long) {
			val now = now()
			// Many small steps are told, and a few are enough.
			if(points.size > 1 && now - points[points.size - 2].first < 500) points.removeLast()
			points.addLast(Pair(now, done))
			while(points.size > 2 && points[1].first < now - 20000) points.removeFirst()
		}
		val perSecond: Long get() {
			val (since, before) = points.firstOrNull() ?: return 0
			val ms = now() - since
			return if(ms < 1000) 0 else maxOf(0, points.last().second - before) * 1000 / ms
		}
	}

	private companion object {
		const val LIST = "transfers.json"
		val OVER = setOf(Transfer.Step.READY, Transfer.Step.NEEDLESS, Transfer.Step.FAILED)
	}
}

private fun JSONArray.objects(): List<JSONObject> = List(length(), ::getJSONObject)
private fun write(file: File, text: String) = file.replace(safe = true) { it.write(text.toByteArray()) }
