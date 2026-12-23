package io.github.trafgals.dmid.core

import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.IOException
import java.security.GeneralSecurityException
import java.security.KeyFactory
import java.security.MessageDigest
import java.security.Signature
import java.security.spec.X509EncodedKeySpec
import java.util.concurrent.atomic.AtomicReferenceArray
import java.util.zip.GZIPInputStream
import org.json.JSONArray
import org.json.JSONException
import org.json.JSONObject

private const val MAX_REVISIONS = 4096
private const val MAX_FILES = 10_000
private const val MAX_CATALOGUE = 8L shl 20
private const val MAX_TEXT = 16 shl 20
private const val MAX_COVER = 1L shl 20
private const val MAX_TITLE = 500
private const val MAX_DETAILS = 100
private const val MAX_DETAIL_NAME = 100
private const val MAX_DETAIL_VALUE = 10_000

// How far ahead to look for a newer list: at the next few, and in larger and larger steps.
private val NEAR = (1..8).toList()
private val FAR = (4..11).map { 1 shl it }

/** The library cannot be shown, for a reason that has nothing to do with the connection. */
class LibraryException(message: String) : IOException(message)

/** One file of a library. [title] is empty if it has none, [duration] in seconds and 0 if it is not known. */
class LibraryFile(val link: Link, val title: String, val cover: Link?, val details: List<Pair<String, String>>, val duration: Long) {
	private val text by lazy { (listOf(title, link.name) + details.flatMap { it.toList() }).joinToString("\n").lowercase() }
	/** Whether all words of a search are in its title or details. */
	fun matches(words: List<String>) = words.all { it in text }
}

/** Many files behind one link. [hash] stands for all that is in the list. docs/dmid/PROTOCOL.md section 8. */
class Library(val revision: Int, val title: String, val cover: Link?, val details: List<Pair<String, String>>, val files: List<LibraryFile>, val hash: String = "") {
	/** An article that leads to a list. */
	internal class Head(val revision: Int, val catalogue: Link, val hash: String)

	companion object {
		private val POINT_PREFIX = "3059301306072a8648ce3d020106082a8648ce3d030107034200".chunked(2).map { it.toInt(16).toByte() }.toByteArray()
		private val HASH = Regex("[0-9a-f]{64}")
		// Nothing that could change how other text on the screen reads.
		private val ODD = Regex("[\\u0000-\\u0008\\u000b-\\u001f\\u007f-\\u009f\\u200e\\u200f\\u202a-\\u202e\\u2066-\\u2069]")
		private val LINE_END = Regex("\\r\\n?")
		private val SPACE = Regex("\\s+")

		fun clean(s: String): String = s.replace(LINE_END, "\n").replace(ODD, "").trim()
		fun oneLine(s: String): String = clean(s).replace(SPACE, " ")

		private fun sha256(data: ByteArray): ByteArray = MessageDigest.getInstance("SHA-256").digest(data)

		/** Reads what an article says. Null if it is not from the owner of the library, or not for this [revision]. */
		internal fun openHead(link: LibraryLink, revision: Int, plain: ByteArray): Head? {
			if(plain.size !in 67..4096) return null
			val point = plain.copyOf(65); val signed = 66 + (plain[65].toInt() and 255)
			if(signed >= plain.size || !sha256(point).contentEquals(link.key)) return null
			val json = plain.copyOfRange(signed, plain.size)
			try {
				val key = KeyFactory.getInstance("EC").generatePublic(X509EncodedKeySpec(POINT_PREFIX + point))
				val right = Signature.getInstance("SHA256withECDSA").run {
					initVerify(key)
					update("dmid-library-v1:$revision:".toByteArray(Charsets.US_ASCII))
					update(json)
					verify(plain, 66, signed - 66)
				}
				if(!right) return null
				val raw = JSONObject(json.toString(Charsets.UTF_8))
				val catalogue = Link.parse(raw.opt("catalogue") as? String ?: return null)
				val hash = raw.opt("sha256") as? String ?: return null
				return if(HASH.matches(hash) && catalogue.length <= MAX_CATALOGUE) Head(revision, catalogue, hash) else null
			} catch(e: GeneralSecurityException) { return null } catch(e: JSONException) { return null } catch(e: LinkException) { return null }
		}

		/**
		 * Finds the newest list, beginning with revision [from], which was the newest once. Null if there is none.
		 * An exception means that this is not certain.
		 */
		internal fun newest(link: LibraryLink, pool: Pool, from: Int, wanted: () -> Boolean): Head? {
			val sealer = Sealer(link)
			var best: Head? = null; var problem: IOException? = null
			fun ask(revisions: List<Int>, attempts: IntRange): Boolean {
				val asked = revisions.filter { it < MAX_REVISIONS }.flatMap { r -> attempts.map { Pair(r, it) } }
				val found = AtomicReferenceArray<Head>(asked.size)
				inParallel(asked.size) { i ->
					val (revision, attempt) = asked[i]
					val (body, n) = pool.body(sealer.messageId('h', revision, attempt), 4096, 0, wanted) ?: return@inParallel
					val plain = YEnc.decode(body, n)?.let { sealer.open('h', revision, it) }
					if(plain != null) found.set(i, openHead(link, revision, plain))
				}?.let { problem = it }
				best = asked.indices.mapNotNull { found.get(it) }.maxByOrNull { it.revision } ?: return false
				return true
			}
			// Each round at least halves the way to the newest.
			var at = from - 1
			while(true) {
				if(!ask((NEAR + FAR).map { at + it }, 0..0) &&
					// The first copy of the next one may be gone.
					!ask((NEAR + FAR).map { at + it }, 1 until MAX_ATTEMPTS)) break
				at = best!!.revision
			}
			if(best == null && from > 0) return newest(link, pool, 0, wanted)
			if(best == null) problem?.let { throw it }
			return best
		}

		/** Reads all of a small upload. */
		fun readAll(link: Link, pool: Pool, priority: Int, wanted: () -> Boolean): ByteArray =
			Reader(link, pool, minOf(48L shl 20, Runtime.getRuntime().maxMemory() / 3)).use { reader ->
				val chunks = Layout(link).chunks; val out = ByteArray(link.length.toInt())
				val hands = minOf(chunks, pool.server.connections * 2)
				inParallel(hands) { hand ->
					for(i in hand until chunks step hands) reader.chunk(i, priority, wanted).copyInto(out, i * link.chunkSize)
				}?.let { throw it }
				out
			}

		private fun unzip(data: ByteArray): String? = try {
			GZIPInputStream(ByteArrayInputStream(data)).use { zip ->
				val out = ByteArrayOutputStream(); val part = ByteArray(65536)
				while(true) {
					val n = zip.read(part)
					if(n < 0) break
					out.write(part, 0, n)
					if(out.size() > MAX_TEXT) return null
				}
				out.toByteArray().toString(Charsets.UTF_8)
			}
		} catch(e: IOException) { null }

		/**
		 * The library as it is now. [known] is the newest revision seen so far. [current] is an earlier
		 * result, which is returned if nothing has changed. Gives up if [wanted] turns false.
		 */
		fun fetch(link: LibraryLink, pool: Pool, known: Int, current: Library?, wanted: () -> Boolean): Library {
			val head = newest(link, pool, known, wanted)
				?: throw LibraryException("Nothing was found for this library. It may not be published yet, or be gone from this news server")
			// The number alone is not enough: the owner can use it again, once the articles of an old list are gone.
			if(head.revision == current?.revision && head.hash == current.hash) return current
			val data = try { readAll(head.catalogue, pool, 0, wanted) } catch(e: LostDataException) {
				throw LibraryException("The list of this library is lost: too many of its articles are missing. Its owner can publish it again")
			}
			if(sha256(data).joinToString("") { "%02x".format(it) } != head.hash)
				throw LibraryException("The list of this library is damaged. Its owner can publish it again")
			return try { unzip(data)?.let { parse(it, head.revision, oneLine(link.name), head.hash) } } catch(e: OutOfMemoryError) { null }
				?: throw LibraryException("The list of this library cannot be read")
		}

		/** Reads a list. It is untrusted input, like a link: what does not make sense is left out. Null if it is not a list at all. */
		fun parse(text: String, revision: Int, name: String, hash: String = ""): Library? {
			val raw = try { JSONObject(text) } catch(e: JSONException) { return null } catch(e: StackOverflowError) { return null }
			val listed = raw.optJSONArray("files") ?: return null
			fun link(o: JSONObject, key: String): Link? = (o.opt(key) as? String)?.let { try { Link.parse(it) } catch(e: LinkException) { null } }
			fun cover(o: JSONObject) = link(o, "cover")?.takeIf { it.length <= MAX_COVER }
			fun title(o: JSONObject, other: String) = (o.opt("title") as? String)?.let { oneLine(it).take(MAX_TITLE) }?.ifEmpty { null } ?: other
			fun details(o: JSONObject): List<Pair<String, String>> {
				val all = o.optJSONArray("details") ?: JSONArray()
				return (0 until all.length()).asSequence().mapNotNull { all.optJSONArray(it) }.mapNotNull { d ->
					val key = (d.opt(0) as? String)?.let(::oneLine); val value = (d.opt(1) as? String)?.let(::clean)
					if(d.length() != 2 || key.isNullOrEmpty() || value.isNullOrEmpty() || key.length > MAX_DETAIL_NAME || value.length > MAX_DETAIL_VALUE) null
					else Pair(key, value)
				}.take(MAX_DETAILS).toList()
			}
			val files = (0 until listed.length()).asSequence().mapNotNull { listed.optJSONObject(it) }.mapNotNull { o ->
				val l = link(o, "link") ?: return@mapNotNull null
				val seconds = (o.opt("duration") as? Number)?.toDouble() ?: 0.0
				LibraryFile(l, title(o, oneLine(l.name)), cover(o), details(o), if(seconds in 1.0..1e8 && seconds % 1 == 0.0) seconds.toLong() else 0)
			}.distinctBy { it.link.id }.take(MAX_FILES).toList()
			return Library(revision, title(raw, name), cover(raw), details(raw), files, hash)
		}
	}
}
