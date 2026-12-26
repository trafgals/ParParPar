package io.github.trafgals.dmid.core

import java.io.IOException
import java.nio.ByteBuffer
import java.util.concurrent.atomic.AtomicInteger

/** An upload cannot go on, for a reason that has nothing to do with the connection. */
class UploadException(val kind: Kind, message: String) : IOException(message) {
	/**
	 * EMPTY: there is nothing in the file. CHANGED: it is not the same any more, and has to be uploaded from the
	 * beginning, with a new journal. REFUSED: the server does not take an article. UNSUITABLE: links cannot work with
	 * this server. FULL: the smaller versions were changed too often.
	 */
	enum class Kind { EMPTY, CHANGED, REFUSED, UNSUITABLE, FULL }
}

/** Posts articles of one upload and finds out whether they are there. For any number of threads. */
internal class Placer(val sealer: Sealer, val pool: Pool, private val posting: Posting?, private val priority: Int, private val times: Times, val hands: Hands, val tell: Teller) {
	constructor(link: Link, pool: Pool, posting: Posting?, priority: Int, times: Times, hands: Hands, tell: Teller) : this(Sealer(link), pool, posting, priority, times, hands, tell)
	val patience = Patience(pool, times, hands, tell)
	private val host get() = pool.server.host

	/**
	 * Posts the first [size] bytes of [sealed] under the first attempt number that works, from [attempt] on. Returns
	 * that number. [onwritten]: see [Article.writeTo].
	 */
	fun place(type: Char, index: Int, attempt: Int, sealed: ByteArray, size: Int, onwritten: (Int) -> Unit = {}): Int {
		var refusal = "all $MAX_ATTEMPTS Message-IDs for it are used up"
		for(a in attempt until MAX_ATTEMPTS) {
			val article = Article(sealer, type, index, a, sealed, size, posting!!)
			fun there() = landed(article.id, sealed, size).also { patience.worked() }
			repeat(2) {
				var uncertain = false
				refusal = patience.insist {
					// The connection broke, so the article may have landed. Look before sending it again.
					if(uncertain && there()) return a
					val (taken, line) = try { pool.post(article, priority, hands::going, onwritten) } catch(e: NntpException) {
						if(e.uncertain) uncertain = true
						throw e
					}
					patience.worked()
					if(taken) {
						val id = ID.find(line)?.value
						if(id != null && id != article.id) throw UploadException(UploadException.Kind.UNSUITABLE,
							"$host replaced the Message-ID of an article. Links cannot work with a server that does this")
						return a
					}
					// It may have landed on an earlier try. The wording of refusals varies, so ask instead of reading it.
					if(there()) return a
					line
				}
				hands.sleep(times.retry)
			}
		}
		throw UploadException(UploadException.Kind.REFUSED, "$host refused an article: $refusal")
	}

	/**
	 * Whether the server has an article with this content. Whoever has the link can put something else under the same
	 * Message-ID, so that there is something does not say enough.
	 */
	private fun landed(id: String, sealed: ByteArray, size: Int): Boolean {
		if(!pool.stat(listOf(id), ASK, hands::going)[0]) return false
		val (body, n) = pool.body(id, size + size / 32 + 1024, ASK, hands::going) ?: return false
		return YEnc.decode(body, n)?.let { ByteBuffer.wrap(it) == ByteBuffer.wrap(sealed, 0, size) } ?: false
	}

	/**
	 * Asks the server for articles. [id] says what the Message-ID of a number is. Returns the [numbers] of those that
	 * are not there, and calls [onfound] for the others.
	 */
	fun missing(numbers: IntArray, id: (Int) -> String, onfound: (Int) -> Unit = {}): IntArray {
		val next = AtomicInteger(); val missing = java.util.BitSet()
		hands.run(minOf(pool.server.connections, (numbers.size + DEPTH - 1) / DEPTH)) {
			while(true) {
				val from = next.getAndAdd(DEPTH)
				if(from !in numbers.indices) break
				val some = numbers.copyOfRange(from, minOf(numbers.size, from + DEPTH))
				val there = patience.insist { pool.stat(some.map(id), ASK, hands::going) }
				for(i in some.indices) if(there[i]) onfound(some[i]) else synchronized(missing) { missing.set(some[i]) }
			}
		}
		return missing.stream().toArray()
	}

	/** Those of the articles, by their [numbers], that the server has under no attempt. [onfound] is told the first of the others. */
	fun gone(layout: Layout, numbers: IntArray, onfound: (number: Int, attempt: Int) -> Unit = { _, _ -> }): IntArray = (0 until MAX_ATTEMPTS).fold(numbers) { left, a ->
		missing(left, { sealer.messageId(layout.type(it), layout.index(it), a) }) { onfound(it, a) }
	}

	/** Like [missing], but gives the server time to show them. The ones it returns will not appear any more. */
	fun lost(numbers: IntArray, id: (Int) -> String, onfound: (Int) -> Unit = {}): IntArray {
		var left = missing(numbers, id, onfound)
		for(wait in times.visible) {
			if(left.isEmpty()) break
			hands.sleep(wait)
			left = missing(left, id, onfound)
		}
		return left
	}

	/**
	 * Posts an article that no repair data protects under several attempt numbers, so that there are [count] copies.
	 * [have] are the attempts that hold it already. Returns how many more there are now.
	 */
	fun copies(type: Char, index: Int, plain: ByteArray, count: Int, have: Set<Int>): Int {
		val sealed = sealer.seal(type, index, plain); val there = HashSet(have)
		var next = 0
		while(there.size < count && next < MAX_ATTEMPTS) {
			val placed = HashSet<Int>()
			while(there.size + placed.size < count && next < MAX_ATTEMPTS) {
				if(next !in there) next = try { place(type, index, next, sealed, sealed.size) } catch(e: UploadException) {
					// Every number that it can have is used up. One copy is enough to work with.
					if(e.kind != UploadException.Kind.REFUSED || there.size + placed.size == 0) throw e
					MAX_ATTEMPTS
				}
				if(next < MAX_ATTEMPTS && next !in there) placed.add(next)
				next++
			}
			there.addAll(placed)
			for(lost in lost(placed.toIntArray(), { sealer.messageId(type, index, it) })) there.remove(lost)
		}
		if(there.isEmpty()) throw UploadException(UploadException.Kind.REFUSED, "$host took the articles, but they never appeared")
		return there.size - have.size
	}

	private companion object {
		val ID = Regex("<[^<>\\s]+@[^<>\\s]+>")
		const val DEPTH = 50
	}
}
