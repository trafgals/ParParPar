package io.github.trafgals.dmid.core

import java.io.File
import java.io.IOException
import java.util.concurrent.atomic.AtomicInteger
import kotlin.math.floor

// Looking after uploads: finding out what has gone missing, and posting it again before it is too much.

/** How an upload is, with all that belongs to it. An article holds a part of a file, or repair data. */
class Condition internal constructor(
	/** How many articles there should be, how many of them were missing, and how many of those are back. */
	val articles: Int, val missing: Int, val restored: Int,
	/** How many bytes of the files cannot be brought back, neither from what is left nor from the original file. */
	val lost: Long,
	/** How many of the missing ones the server says to have. Only a few are tried, so there may be more like that. */
	val unread: Int,
	/** How many of those that were tried it has not handed over for another reason. They do not count as missing. */
	val unknown: Int,
	/** How many bytes would have to be read to bring back more, beyond what was allowed. */
	val skipped: Long,
	/** Whether the original file could have helped, but is not there any more, or has changed. */
	val stranded: Boolean,
	/** What kept something from being put back, or from being known. */
	val problem: String?
)

/**
 * One upload on the server, that with this [link]. [make] makes a [Placer] for it. [rows] is how many extra rows it should have, if anybody
 * knows. [memory] is about how many bytes this may use.
 */
internal class Health(link: Link, private val make: () -> Placer, private val memory: Long, rows: Int = 0) {
	private val placer = make()
	private val pool = placer.pool
	private val hands = placer.hands
	private val tell = placer.tell
	val layout = Layout(link, maxOf(rows, findRows(link) { layout, numbers -> placer.gone(layout, numbers) }))
	val size = (0 until layout.articles).sumOf { layout.articleLength(it).toLong() }
	/** An article is in memory as it came, decoded, and decrypted. */
	private val threads = (memory / (3L * layout.blockLength(0))).coerceIn(1, pool.server.connections.toLong()).toInt()

	private val attempts = ByteArray(layout.articles) { -1 } // see Sender
	private val gone: List<Int> get() = attempts.indices.filter { attempts[it] < 0 }
	private val refused = HashSet<Int>() // the server does not take them
	private val kept = HashSet<Int>() // it does not hand them over, but does not say either that they are gone
	private val foreign = HashSet<List<Int>>() // steps that lead to something else, by what they calculate
	private val placed = AtomicInteger()
	private var original = false

	/** See [Condition]. */
	var missing = 0
		private set
	var unread = 0
		private set
	var unknown = 0
		private set
	var skipped = 0L
		private set
	/** Whether the original was changed while it was needed. */
	var changed = false
		private set
	@Volatile var problem: String? = null
		private set
	val restored: Int get() = missing - gone.size
	val lost: Long get() = if(original) 0 else rescue(layout, gone).left.filter { it < layout.chunks }.sumOf { layout.chunkLength(it).toLong() }

	/**
	 * Asks for all articles, and reads about so many [samples], chosen by chance: some servers say that they have what
	 * they cannot deliver.
	 */
	fun check(samples: Double) {
		tell.begin(Phase.CHECKING, 0, size)
		val none = placer.gone(layout, IntArray(layout.articles) { it }) { n, attempt ->
			attempts[n] = attempt.toByte()
			tell.add(layout.articleLength(n).toLong())
		}
		missing = none.size
		val some = attempts.indices.filter { attempts[it] >= 0 }.shuffled().take(floor(samples + Math.random()).toInt()); val next = AtomicInteger()
		hands.run(minOf(threads, some.size)) {
			while(true) {
				val n = some.getOrNull(next.getAndIncrement()) ?: break
				try { read(n) } catch(e: NntpException) {
					if(e.kind != NntpException.Kind.PROTOCOL) throw e
					synchronized(this) { unknown++ }
					problem = e.message
				}
			}
		}
		tell.add(none.sumOf { layout.articleLength(it).toLong() })
		tell.tellNow()
	}

	/** The content of an article, or null if the server has no good copy of it. Then it counts as missing from now on. */
	private fun read(n: Int): ByteArray? {
		val type = layout.type(n); val index = layout.index(n)
		for(a in attempts[n] until MAX_ATTEMPTS) {
			val data = placer.patience.insist { pool.article(placer.sealer, type, index, a, layout.articleLength(n), CARE, hands::going) } ?: continue
			attempts[n] = a.toByte()
			return data
		}
		synchronized(this) {
			attempts[n] = (-2 - attempts[n]).toByte() // it can be posted under the next number
			missing++
			unread++
		}
		return null
	}

	/**
	 * Posts again what is missing. If much of it is, that comes from the [original], which is only asked for then: null
	 * if it is not there any more. Its extra rows are in [rowsFile] meanwhile. Everything else is calculated from the
	 * rest of the upload, for which it reads up to about [limit] bytes from the server. Returns how many of them are left.
	 */
	fun repair(limit: Long, rowsFile: File, original: () -> Original?): Long {
		// A few articles of an extra row are quicker to calculate from the others in it.
		val many = gone.groupBy(layout::line).filter { (line, some) -> line < layout.groups || some.size > layout.groupRepair }.values.flatten()
		val file = if(many.isEmpty()) null else original()
		if(file == null) rowsFile.delete() // from another time
		else {
			this.original = true
			try {
				Sender(layout, file, rowsFile, attempts, make(), memory, ::refuse) { _, _, _ -> placed.incrementAndGet() }.send(many.toIntArray())
				rowsFile.delete()
			} catch(e: UploadException) {
				if(e.kind != UploadException.Kind.CHANGED) throw e
				this.original = false
				changed = true
				rowsFile.delete()
			}
		}
		return calculate(limit)
	}
	/** One article that cannot be placed must not keep the others from it. A server that takes nothing at all is another matter. */
	private fun refuse(n: Int, e: UploadException) = synchronized(refused) {
		refused.add(n)
		problem = e.message
		if(refused.size >= 10 && placed.get() == 0) throw e
	}

	/** Brings back what is possible from what the server still has. */
	private fun calculate(limit: Long): Long {
		var done = 0L; var left = limit
		while(true) {
			fun Step.wanted() = lost.filter { attempts[it] < 0 && it !in refused }
			val spoilt = kept.map { Pair(layout.setOf(layout.line(it)), layout.column(it)) }.toSet()
			val plan = rescue(layout, (gone + kept).distinct(), usable = { set, column -> Pair(set, column) !in spoilt })
			val (steps, more) = choose(layout, plan.steps.filter { it.wanted().isNotEmpty() && it.lost !in foreign }, left)
			skipped = more
			// Those that need what others bring back come later.
			val ready = steps.filter { step -> step.needs.all { attempts[it] >= 0 } }
			if(ready.isEmpty()) break
			tell.begin(Phase.RESCUING, done, done + steps.flatMap { it.wanted() }.sumOf { layout.articleLength(it).toLong() })
			val new = ArrayList<Int>()
			for(step in ready) try {
				left -= step.cost
				step.take(step.wanted(), memory, threads, hands, { n, _ -> fetch(n) }) { n, content ->
					if(place(n, content)) new.add(n)
					done += layout.articleLength(n)
					tell.add(layout.articleLength(n).toLong())
				}
			} catch(e: MissingException) { /* there may be another way */ } catch(e: ForeignException) {
				foreign.add(step.lost)
				problem = e.message
			}
			// What the server took, but never shows, is posted again under the next number.
			for(n in placer.lost(new.toIntArray(), { placer.sealer.messageId(layout.type(it), layout.index(it), attempts[it].toInt()) })) attempts[n] = (-2 - attempts[n]).toByte()
		}
		tell.tellNow()
		return left
	}
	private fun fetch(n: Int): ByteArray = try { if(attempts[n] < 0) null else read(n) } catch(e: NntpException) {
		if(e.kind != NntpException.Kind.PROTOCOL || synchronized(kept) { kept.add(n); kept.size >= 10 }) throw e
		problem = e.message
		null
	} ?: throw MissingException(n)
	private fun place(n: Int, content: ByteArray): Boolean {
		val type = layout.type(n); val index = layout.index(n)
		val sealed = placer.sealer.seal(type, index, content.copyOf(layout.articleLength(n)))
		try { attempts[n] = placer.place(type, index, -1 - attempts[n], sealed, sealed.size).toByte() } catch(e: UploadException) {
			if(e.kind != UploadException.Kind.REFUSED) throw e
			refuse(n, e)
			return false
		}
		placed.incrementAndGet()
		return true
	}
}

/**
 * Looks after an upload with all that belongs to it: its smaller versions, its still pictures, and the list that leads
 * to them. Finds out what has gone missing, and posts it again. Without a [posting] it only finds out.
 */
class Care(private val link: Link, private val pool: Pool, private val posting: Posting?, private val times: Times = Times(), private val memory: Long = Runtime.getRuntime().maxMemory() / 4) {
	/**
	 * [journal] is the one that the [Uploader] had for it, and does not have to exist. If it does, [open] opens the file.
	 * That is only asked for if it is needed, and only used if it is still the same. Then nothing can be lost. There can be
	 * another file next to the journal for some time, ".tmp", with about 1 % of the upload.
	 *
	 * Up to about [limit] bytes are read from the server for repairs, and as a test about so many [samples] of what it says
	 * to have. When [wanted] turns false this stops within a few seconds, with a [java.util.concurrent.CancellationException].
	 * A [NntpException] says that the server is the problem, and then nothing is certain. What was put back until then stays.
	 */
	fun look(journal: File, open: () -> Source, limit: Long = 2_000_000_000, samples: Int = 16, wanted: () -> Boolean = { true }, progress: (Progress) -> Unit = {}): Condition {
		// Each upload says how far it is, but only all of them together are of interest.
		var before = 0L; var now = link; var all = link.length
		val tell = Teller { progress(if(it.phase == Phase.CHECKING) Progress(it.phase, before + (it.done.toDouble() / it.total * now.length).toLong(), all, it.problem) else it) }
		fun placer(link: Link) = Placer(link, pool, posting, CARE, times, Hands(wanted), tell)
		val about = (if(journal.exists()) try { Journal(journal).use { it.about } } catch(e: IOException) { null } else null)
			?.takeIf { it.optString("link").substringBefore("&dn=") == link.id }
		if(Layout(link).articles > MOST) throw IOException("This upload is too large for the app to look after it")
		val lists = placer(link).lists(link); val newest = lists.firstOrNull()
		val links = listOf(link) + newest?.list?.run { versions.map { it.link } + listOfNotNull(stills?.link) + subtitles.map { it.link } }.orEmpty()
			.filter { it.id != link.id && Layout(it).articles <= MOST }.distinctBy { it.id }
		all = links.sumOf { it.length }

		var articles = 0; var missing = 0; var restored = 0; var lost = 0L; var unread = 0; var unknown = 0; var skipped = 0L; var stranded = false; var problem: String? = null; var left = limit
		fun attempt(work: () -> Unit) = try { work() } catch(e: UploadException) { problem = e.message } catch(e: NntpException) {
			// Then this account may only read, and it is still good to know what is missing.
			if(e.kind != NntpException.Kind.DENIED && e.kind != NntpException.Kind.AUTH) throw e
			problem = e.message
		}
		for(l in links) {
			now = l
			val own = l === link
			val health = Health(l, { placer(l) }, memory, if(own) about?.optInt("rows")?.takeIf { it in 0..MAX_ROWS } ?: 0 else 0)
			health.check(samples.toDouble() / links.size)
			var source: Source? = null
			if(health.missing > 0 && posting != null) attempt {
				try {
					left = health.repair(left, File(journal.path + ".tmp")) {
						if(!own || about == null) null
						else try { Original(open().also { source = it }).takeIf { it.isThat(about) } } catch(e: IOException) { null }.also { if(it == null) stranded = true }
					}
				} finally { source?.close() }
			}
			articles += health.layout.articles
			missing += health.missing
			restored += health.restored
			lost += health.lost
			unread += health.unread
			unknown += health.unknown
			skipped += health.skipped
			if(health.changed) stranded = true
			if(health.restored < health.missing || health.unknown > 0) health.problem?.let { problem = it }
			before += l.length
		}
		if(newest != null) {
			val gone = maxOf(0, LIST_COPIES - lists.count { it.index == newest.index && it.text == newest.text })
			articles += LIST_COPIES
			missing += gone
			if(gone > 0 && posting != null) attempt { restored += minOf(gone, placer(link).postList(link) { (it ?: newest).text }) }
		}
		return Condition(articles, missing, restored, lost, unread, unknown, skipped, stranded, problem)
	}

	private companion object {
		/** About 700 GB. Whoever has a link can say what its small versions are, and nobody could count these any more. */
		const val MOST = 1_000_000
	}
}
