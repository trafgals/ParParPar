package io.github.trafgals.dmid.core

import java.io.File
import java.util.concurrent.ConcurrentLinkedQueue
import java.util.concurrent.atomic.AtomicInteger

/** A video: its size as it is shown, turned the right way up, its duration in seconds, and its content. */
class Video(val width: Int, val height: Int, val duration: Double, val source: Source) {
	init { require(width in 1..100_000 && height in 1..100_000 && duration > 0 && duration < 1e8) { "the size or the duration of a video is out of range" } }
	/** For example "480p". */
	val label: String get() = "${minOf(width, height)}p"
	internal val bitrate: Long get() = Math.round(source.length * 8 / duration)
}

/**
 * Small pictures of a video, one for every [every] seconds of it, the first at its beginning. [source] has all of
 * them, JPEG files, one after the other. [sizes] says how many bytes each has.
 */
class Pictured(val every: Int, val width: Int, val height: Int, val sizes: List<Int>, val source: Source) {
	init {
		require(every in 1..86400 && width in 1..100_000 && height in 1..100_000) { "a number for the still pictures is out of range" }
		require(sizes.size in 1..MAX_STILLS && sizes.all { it in 1..(1 shl 20) } && sizes.sumOf { it.toLong() } == source.length) { "the sizes of the still pictures are not right" }
		require(source.length <= Int.MAX_VALUE) { "the still pictures are too large" }
	}
}

/**
 * Uploads smaller versions of a video, and its still pictures, and then a list that leads to them from the [link] of
 * the original. It does not matter whether the original is there already. Versions of other sizes that it had before stay.
 *
 * What is done is kept in [folder]. If it stops, for whatever reason, another one with the same files and the same
 * folder goes on where it was. A file that has changed since then is uploaded again. The folder is never deleted
 * here. Delete it when [upload] has returned.
 */
class SmallVersions(private val link: Link, private val original: Video, private val versions: List<Video>, private val stills: Pictured?, folder: File,
		private val pool: Pool, private val posting: Posting, private val times: Times = Times(), memory: Long = Runtime.getRuntime().maxMemory() / 4) {
	private val uploads: List<Uploader>

	init {
		require(versions.size in 0..MAX_VERSIONS && versions.map { it.label }.distinct().size == versions.size) { "there can only be one version of each size" }
		require(versions.isNotEmpty() || stills != null) { "there is nothing to upload" }
		folder.mkdirs()
		val file = link.name.trimEnd('/').substringAfterLast('/')
		val name = (if(file.lastIndexOf('.') > 0) file.substringBeforeLast('.') else file).ifEmpty { "video" }
		fun uploader(source: Source, end: String, what: String, shape: Shape): Uploader {
			val journal = File(folder, "$what.dmid-upload")
			fun begin() = Uploader(source, "$name-$end", journal, pool, posting, shape, UPLOAD_FIRST, times, memory)
			return try { begin() } catch(e: UploadException) {
				if(e.kind != UploadException.Kind.CHANGED) throw e
				// Nobody has its link yet, or a new list will replace it.
				journal.delete()
				begin()
			}
		}
		uploads = versions.map { v -> uploader(v.source, "${v.label}.mp4", v.label, shape(minOf(v.width, v.height))) } +
			listOfNotNull(stills?.let { uploader(it.source, "stills.jpgs", "stills", STILLS) })
	}

	/** Uploads everything, and returns what is in the list then. [wanted], [progress] and exceptions: see [Uploader.upload]. */
	fun upload(wanted: () -> Boolean = { true }, progress: (Progress) -> Unit = {}): VersionList {
		val size = uploads.sumOf { it.size }; var before = 0L
		// One after the other. Together they would not be done sooner, but need more memory.
		for(u in uploads) {
			u.upload(wanted) { progress(Progress(it.phase, before + if(it.phase == Phase.CHECKING) u.size else it.done, size, it.problem)) }
			before += u.size
		}

		val placer = Placer(link, pool, posting, UPLOAD_FIRST, times, Hands(wanted), Teller {})
		var tried = -1
		while(true) {
			val found = copies(placer); val newest = found.firstOrNull()
			val list = after(newest?.list); val text = list.format(maxOf(1, Math.round(original.duration)))
			val have = found.filter { it.index == newest!!.index && it.text == text }.map { it.attempt }.toSet()
			val index = maxOf(tried, newest?.index ?: -1) + 1
			// Readers look at the first copies first. They have to see this list there, not an older one, or that of
			// someone who was quicker. In that case both belong into the next one.
			val seen = found.find { it.attempt == 0 } ?: newest
			if(have.isNotEmpty() && (seen!!.text == text || (tried < 0 && index == MAX_LISTS))) {
				placer.copies('m', newest!!.index, text.toByteArray(), COPIES, have) // some of them may have gone missing
				return list
			}
			if(index >= MAX_LISTS) throw UploadException(UploadException.Kind.FULL, "The smaller versions of a video can only be changed ${MAX_LISTS - 1} times")
			placer.copies('m', index, text.toByteArray(), COPIES, emptySet())
			tried = index
		}
	}

	/** The list that comes after [old], which can have versions of other sizes. */
	private fun after(old: VersionList?): VersionList {
		val made = versions.mapIndexed { i, v -> Version(uploads[i].link, v.width, v.height, v.bitrate) }
		val starts = stills?.sizes?.runningFold(0) { at, n -> at + n }?.toIntArray()
		return VersionList(
			(made + old?.versions.orEmpty().filter { o -> made.none { it.label == o.label } }).take(MAX_VERSIONS).sortedBy { it.bitrate },
			if(stills != null) Stills(uploads.last().link, stills.every, stills.width, stills.height, starts!!) else old?.stills,
			Version(link, original.width, original.height, original.bitrate)
		)
	}

	private class Copy(val index: Int, val attempt: Int, val text: String, val list: VersionList)

	/**
	 * All lists that the server has, the newest first. What cannot be read does not count, or it could be in the way
	 * for ever. An exception means that this is not certain.
	 */
	private fun copies(placer: Placer): List<Copy> {
		val next = AtomicInteger(); val found = ConcurrentLinkedQueue<Copy>()
		placer.hands.run(pool.server.connections) {
			while(true) {
				val n = next.getAndIncrement()
				if(n >= MAX_LISTS * MAX_ATTEMPTS) break
				val index = n / MAX_ATTEMPTS; val attempt = n % MAX_ATTEMPTS
				placer.patience.insist { VersionList.copy(pool, placer.sealer, index, attempt, ASK, placer.hands::going) }
					?.let { text -> VersionList.parse(text, link)?.let { found.add(Copy(index, attempt, text, it)) } }
			}
		}
		return found.sortedWith(compareBy({ -it.index }, { it.attempt }))
	}

	private companion object {
		// Nothing else protects a list, so it is there several times.
		const val COPIES = 3
		// Short articles and small groups for what is meant for slow connections: the first picture comes sooner,
		// and a repair needs little extra data.
		fun shape(size: Int) = if(size <= 480) Shape(128000, 1, 2) else if(size <= 1080) Shape(256000, 8, 3) else Shape(768000, 16, 4)
		val STILLS = Shape(64000, 1, 2)
	}
}
