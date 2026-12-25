package io.github.trafgals.dmid.core

import java.io.Closeable
import java.io.File
import java.io.IOException
import java.io.RandomAccessFile
import java.nio.ByteBuffer
import java.nio.channels.FileChannel
import org.json.JSONObject

/** Something to upload. Several threads read from it at the same time, at different places. */
interface Source : Closeable {
	/** Its length in bytes, as it is now. */
	val length: Long
	/** When it was last changed, in milliseconds since 1970. 0 if nobody knows. */
	val modified: Long
	/** Reads up to [count] bytes from position [at] on. Returns how many it were; 0 or less at the end. */
	fun read(at: Long, to: ByteArray, offset: Int, count: Int): Int
	override fun close() {}
}

/** A file, or anything else that a channel can read from at any place. [changed] says when it was last changed. */
class FileSource(private val channel: FileChannel, private val changed: () -> Long = { 0 }) : Source {
	constructor(file: File) : this(RandomAccessFile(file, "r").channel, file::lastModified)

	override val length: Long get() = channel.size()
	override val modified: Long get() = changed()
	override fun read(at: Long, to: ByteArray, offset: Int, count: Int): Int = channel.read(ByteBuffer.wrap(to, offset, count), at)
	override fun close() = channel.close()
}

/**
 * Uploads a file: adds repair data, encrypts, posts, and then makes sure that every article can be read back.
 *
 * What is done is kept in [journal], a small file that does not have to exist yet. If the upload stops, for whatever
 * reason, an uploader for the same file and the same journal goes on where it was, and the link stays the same.
 * The journal is never deleted here. Delete it to begin anew. When [finished] is true and the link is safe, it is still
 * good for something: [Care] knows by it whether a file is the original of the upload.
 * There can be another file next to it, ".tmp", with the repair data that is posted in the end: about 1 % of the upload.
 *
 * Creating one reads and writes files, but does not need the network. It throws an [UploadException] if the file is
 * empty, or not the one that the journal is about. [memory] is about how many bytes [upload] may use.
 */
class Uploader internal constructor(private val source: Source, name: String, journal: File, private val pool: Pool, private val posting: Posting,
		shape: Shape, private val priority: Int, private val times: Times, private val memory: Long) {
	constructor(source: Source, name: String, journal: File, pool: Pool, posting: Posting, shape: Shape = Shape.ORIGINAL,
		times: Times = Times(), memory: Long = Runtime.getRuntime().maxMemory() / 4) : this(source, name, journal, pool, posting, shape, TRANSFER, times, memory)

	private val journal = Journal(journal)
	private val rowsFile = File(journal.path + ".tmp")
	/** Known, and safe in the journal, before anything is posted. */
	val link: Link
	/** Whether an earlier upload goes on. */
	val resumed: Boolean
	/** Whether everything has been uploaded and can be read. */
	val finished: Boolean get() = journal.finished
	/** How much there is to send in total, with the repair data. */
	val size: Long

	private val layout: Layout
	private val attempts: ByteArray // see Sender
	private val original = Original(source)

	init {
		val length = original.length
		if(length <= 0) throw UploadException(UploadException.Kind.EMPTY, "The file is empty")
		val about = this.journal.about
		resumed = about != null
		if(about == null) {
			link = Link.create(length, name, shape)
			layout = Layout(link, Layout(link).usualRows)
			rowsFile.delete() // it would be about another upload
			this.journal.begin(original.about().put("rows", layout.rows).put("link", link.canonical()))
		} else {
			if(!original.isThat(about))
				throw UploadException(UploadException.Kind.CHANGED, "The file has changed since its upload began. It has to be uploaded again from the beginning")
			link = try { Link.parse(about.optString("link")) } catch(e: LinkException) { throw IOException("$journal is damaged: it has no usable link", e) }
			if(link.length != length) throw IOException("$journal is damaged: its link belongs to another file")
			// An upload that began before there were extra rows gets them too.
			layout = Layout(link, about.optInt("rows", -1).takeIf { it in 0..MAX_ROWS } ?: Layout(link).usualRows)
		}
		size = (0 until layout.articles).sumOf { layout.articleLength(it).toLong() }
		attempts = ByteArray(layout.articles) { -1 }
		this.journal.read { type, index, attempt -> if(attempt < MAX_ATTEMPTS && layout.has(type, index)) attempts[layout.number(type, index)] = attempt.toByte() }
	}

	/**
	 * Uploads what is missing, and returns when everything can be read back. That can take some minutes longer than
	 * sending it. When [wanted] turns false it stops within a few seconds, with a [java.util.concurrent.CancellationException].
	 * Other exceptions say what is wrong: an [UploadException], or a [NntpException] whose kind is DENIED if the
	 * account may not post. After any of them, another call goes on from there.
	 *
	 * [progress] and [wanted] are called often and by different threads, but [progress] only by one at a time.
	 */
	fun upload(wanted: () -> Boolean = { true }, progress: (Progress) -> Unit = {}) {
		val tell = Teller(progress)
		if(finished) return tell.begin(Phase.CHECKING, size, size)
		try {
			Sender(layout, original, rowsFile, attempts, Placer(link, pool, posting, priority, times, Hands(wanted), tell), memory) { type, index, attempt ->
				journal.add(type, index, attempt.toLong())
			}.send(IntArray(layout.articles) { it })
			journal.finish()
			tell.tellNow()
		} finally { journal.close() }
		rowsFile.delete()
	}
}
