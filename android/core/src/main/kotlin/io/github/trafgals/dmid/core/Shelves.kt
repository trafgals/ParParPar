package io.github.trafgals.dmid.core

import java.io.Closeable
import java.io.IOException
import java.text.Normalizer
import java.time.LocalDate
import java.time.LocalDateTime
import java.time.ZoneOffset
import java.util.Locale
import java.util.concurrent.CancellationException
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

/**
 * What other apps see of libraries: a folder for each of them, in that TV, Movies, Music and Other, and in those the
 * series, albums and files. The folders of the library's owner are next to them. It looks like on the drive of the desktop
 * app, see lib/dmid/drive/libraries.js.
 *
 * Everything here may ask the news server first, and gives up if it is no longer `wanted`. [title] is what to call a
 * library, [revision] the newest list of it that was seen, and [found] is told of every list.
 */
class Shelves(private val line: Line, private val title: (LibraryLink) -> String, private val revision: (LibraryLink) -> Int, private val lookAgain: Long = LOOK_AGAIN, private val found: (LibraryLink, Library) -> Unit = { _, _ -> }) : Closeable {
	/**
	 * A file or a folder. Its [id] is where it is, so it means the same tomorrow, unless somebody has changed the library.
	 * [time] is in milliseconds, or 0 if nobody knows it. An empty file has no [link].
	 */
	class Node(val id: String, val name: String, val folder: Boolean, val length: Long, val time: Long, val link: Link?)
	/** What is in a folder. [cut]: that is not all, because there is too much for one list. */
	class Listed(val nodes: List<Node>, val cut: Boolean)

	/** The libraries that there are. */
	@Volatile var links: List<LibraryLink> = listOf()
		set(value) = synchronized(shelves) {
			field = value
			shelves.keys.retainAll(value.mapTo(HashSet()) { it.short }) // their lists can be large
		}
	private val shelves = HashMap<String, Shelf>() // guarded by itself
	private fun shelf(short: String): Shelf = synchronized(shelves) {
		val link = links.firstOrNull { it.short == short } ?: throw GoneException("This library is not shown here any more")
		return shelves.getOrPut(short) { Shelf(link) }
	}
	private fun names(): List<Pair<LibraryLink, String>> {
		val taken = HashSet<String>()
		return links.map { Pair(it, unique(folderName(title(it), "Library"), taken, true)) }
	}
	private fun top(link: LibraryLink, name: String) = Node("$TOP${link.short}", name, true, 0, 0, null)

	/** Whether something is in a folder, or in one of those in it. */
	fun isIn(folder: String, id: String) = folder == TOP || id == folder || id.startsWith("$folder/")
	fun node(id: String, wanted: () -> Boolean = { true }): Node {
		if(id == TOP) return Node(TOP, "", true, 0, 0, null)
		val short = id.removePrefix(TOP).substringBefore('/'); val shelf = shelf(short)
		if(id == TOP + short) return names().first { it.first.short == short }.let { (link, name) -> top(link, name) }
		return with { shelf.node(id, it, wanted) }
	}
	fun list(id: String, wanted: () -> Boolean = { true }): Listed {
		if(id == TOP) return Listed(names().map { (link, name) -> top(link, name) }, false)
		return with { shelf(id.removePrefix(TOP).substringBefore('/')).list(id, it, wanted) }
	}
	/** What has all of these words in its name, or for the owner's folders in its path. Not more than [most], and what can be found in [time] milliseconds. */
	fun search(text: String, most: Int, time: Long, wanted: () -> Boolean = { true }): Listed {
		val words = text.lowercase().split(' ').filter { it.isNotEmpty() }; val until = now() + time
		if(words.isEmpty()) return Listed(listOf(), false)
		return with { pool ->
			val out = ArrayList<Node>()
			Listed(out, links.any { !shelf(it.short).search(words, most, until, out, pool, wanted) })
		}
	}
	private fun <T> with(work: (Pool) -> T): T = (line.take() ?: throw NntpException(NntpException.Kind.AUTH, "There is no news server yet")).use { patiently({ it.pool.retry() }) { work(it.pool) } }

	private class Folder(val id: String) {
		val nodes = ArrayList<Node>()
		val taken = HashSet<String>()
	}
	/** The files of a section in their folders */
	private class Arranged(val folders: Map<String, Folder>, val nodes: Map<String, Node>)

	private inner class Shelf(private val link: LibraryLink) {
		private val id = TOP + link.short
		private var library: Library? = null
		private var lookedAt = 0L
		private var names = mapOf<String, Category>() // of the folders that the sections are
		private val arranged = object : LinkedHashMap<Category, Arranged>(4, .75f, true) {
			override fun removeEldestEntry(eldest: Map.Entry<Category, Arranged>) = size > 2 // they can be large
		}

		@Synchronized private fun look(pool: Pool, wanted: () -> Boolean): Library {
			library?.let { if(now() - lookedAt < lookAgain) return it }
			val before = library
			val new = try { Library.fetch(link, pool, maxOf(revision(link), before?.revision ?: 0), before, wanted) } catch(e: IOException) { before ?: throw e }
			if(new !== before) {
				// The owner may have a folder with that name, and even one with the number that it would get then.
				names = new.sections.associate { s ->
					val name = NAMES.getValue(s.category); var own = name; var n = 2
					while(new.folders?.find("", own, pool, wanted, true) != null) own = "$name (${n++})"
					own to s.category
				}
				arranged.clear()
				library = new
				found(link, new)
			}
			lookedAt = now()
			return new
		}
		@Synchronized private fun section(category: Category, pool: Pool, wanted: () -> Boolean): Arranged {
			look(pool, wanted)
			// This may have been a newer list, without this section.
			val name = names.entries.firstOrNull { it.value == category }?.key ?: throw gone()
			arranged[category]?.let { return it }
			val whole = library!!.with(category, pool, wanted)
			// Its files are not gone, so an empty or shorter folder would be a lie.
			whole.sections.firstOrNull { it.category == category }?.problem?.let { throw LibraryException(it) }
			library = whole
			return arrange("$id/$name", whole.files(category)).also { arranged[category] = it }
		}
		/** Where in this library something is, and the section if it is one of these. */
		private fun place(node: String, pool: Pool, wanted: () -> Boolean): Triple<Library, String, Category?> {
			val library = look(pool, wanted); val path = node.removePrefix(id).removePrefix("/")
			return Triple(library, path, synchronized(this) { names[path.substringBefore('/')] })
		}

		fun node(node: String, pool: Pool, wanted: () -> Boolean): Node {
			val (library, path, category) = place(node, pool, wanted)
			if(category != null) return if('/' !in path) Node(node, path, true, 0, 0, null) else section(category, pool, wanted).nodes[node] ?: throw gone()
			return library.folders?.find(path.substringBeforeLast('/', ""), path.substringAfterLast('/'), pool, wanted)?.let(::node) ?: throw gone()
		}
		private fun node(i: Folders.Item) = Node("$id/${i.inside}", i.name, i.folder, i.length, i.time * 1000, i.link)
		private fun gone() = GoneException("This is not in the library any more")

		fun list(node: String, pool: Pool, wanted: () -> Boolean): Listed {
			val (library, path, category) = place(node, pool, wanted)
			if(category != null) return Listed(section(category, pool, wanted).folders[node]?.nodes ?: throw gone(), false)
			val sections = if(path.isEmpty()) synchronized(this) { names.keys.toList() }.map { Node("$id/$it", it, true, 0, 0, null) } else listOf()
			val folders = library.folders ?: return if(path.isEmpty()) Listed(sections, false) else throw gone()
			val some = folders.list(path, null, MOST, pool, wanted)
			if(some.items.isEmpty() && path.isNotEmpty() && folders.find(path.substringBeforeLast('/', ""), path.substringAfterLast('/'), pool, wanted)?.folder != true) throw gone()
			return Listed(sections + some.items.map(::node), some.next != null)
		}
		/** Adds what it finds to [out]. Returns whether it has looked at everything. */
		fun search(words: List<String>, most: Int, until: Long, out: MutableList<Node>, pool: Pool, wanted: () -> Boolean): Boolean {
			val enough = { out.size >= most || now() >= until }
			if(enough()) return false
			val library = look(pool, wanted)
			for(category in library.sections.map { it.category }) {
				if(enough()) return false
				for(n in section(category, pool, wanted).nodes.values) if(n.name.lowercase().let { name -> words.all { it in name } }) if(out.size < most) out.add(n) else return false
			}
			val folders = library.folders ?: return true
			if(enough()) return false
			return folders.search("", words, null, most - out.size, until - now(), pool, wanted).also { out.addAll(it.items.map(::node)) }.next == null
		}
	}

	// --- What is in the files ---

	private val uploads = HashMap<String, Upload>()
	private val timer = Executors.newSingleThreadScheduledExecutor { Thread(it, "dmid").apply { isDaemon = true } }
	internal class Upload(val reader: Reader, val use: Line.Use) {
		var users = 0
		var idle = 0L
	}
	/** Opens a file, to read from anywhere in it. Several threads can do that, but not with the same one. */
	fun open(link: Link): Open = synchronized(uploads) {
		// Many small files can be in the same upload. What is read of that for one is there for the next.
		val id = link.whole.id
		val upload = uploads[id]?.takeIf { it.use.pool.hopeful } ?: (line.take() ?: throw NntpException(NntpException.Kind.AUTH, "There is no news server yet")).let {
			Upload(Reader(link.whole, it.pool, Runtime.getRuntime().maxMemory() / 12), it).also { new -> uploads.put(id, new)?.let { old -> if(old.users == 0) drop(old) } }
		}
		upload.users++
		return Open(link, upload)
	}
	private fun leave(upload: Upload): Unit = synchronized(uploads) {
		if(--upload.users > 0) return
		upload.idle = now()
		if(uploads.values.none { it === upload }) return drop(upload)
		val idle = uploads.filterValues { it.users == 0 }.toList().sortedBy { it.second.idle }
		for((id, old) in idle.dropLast(2)) drop(uploads.remove(id)!!.also { check(it === old) })
		if(!timer.isShutdown) timer.schedule(::tidy, LINGER + 10, TimeUnit.MILLISECONDS)
	}
	private fun tidy(): Unit = synchronized(uploads) { for((id, u) in uploads.toList()) if(u.users == 0 && now() - u.idle >= LINGER) drop(uploads.remove(id)!!) }
	private fun drop(upload: Upload) {
		upload.reader.close()
		upload.use.close()
	}

	inner class Open internal constructor(private val link: Link, private val upload: Upload) : Closeable {
		private inner class Place(var at: Long) { val stream = upload.reader.open(link.offset + at, true) }
		/** Where it is read from, the last one at the end: a player also looks at the end of a film. */
		private val places = ArrayList<Place>()
		@Volatile private var closed = false
		val length: Long get() = link.length

		/** Reads [count] bytes from position [from] on, or fewer at the end. What is lost is an [IOException]: whoever copies a file must not take zeros for it. */
		fun read(from: Long, to: ByteArray, count: Int): Int {
			val wanted = minOf(count.toLong(), link.length - from).toInt(); var n = 0
			if(wanted <= 0) return 0
			patiently({ upload.use.pool.retry() }) {
				if(closed) throw CancellationException()
				while(n < wanted) {
					val at = from + n; val place = places.firstOrNull { it.at == at }?.also { places.remove(it) } ?: Place(at)
					if(places.size == PLACES) places.removeAt(0).stream.close()
					places.add(place)
					val step = try { place.stream.read(to, n, wanted - n) } catch(e: IOException) {
						places.remove(place)
						place.stream.close()
						throw e
					}
					place.at += step
					n += step
				}
			}
			return n
		}
		/** Ends a read, too. */
		override fun close() {
			if(closed) return
			closed = true
			for(p in places) p.stream.close()
			leave(upload)
		}
	}

	override fun close() {
		timer.shutdownNow()
		synchronized(uploads) {
			uploads.values.forEach(::drop)
			uploads.clear()
		}
	}

	companion object {
		/** The [Node.id] of the folder with all libraries */
		const val TOP = "/"
		private const val LOOK_AGAIN = 5 * 60_000L // for a newer list, ms
		private const val MOST = 20_000 // files in a list
		private const val LINGER = 30_000L // how long to keep what was read of an upload, ms
		private const val PATIENCE = 20_000L // how long to go on trying if the server cannot be reached, ms
		private const val PLACES = 4
		private val NAMES = mapOf(Category.TV to "TV", Category.MOVIES to "Movies", Category.MUSIC to "Music", Category.OTHER to "Other")

		/** A short interruption should not make another app fail that reads from here. */
		private inline fun <T> patiently(again: () -> Unit, work: () -> T): T {
			val until = now() + PATIENCE; var pause = 500L
			while(true) {
				try { return work() } catch(e: NntpException) {
					if((e.kind != NntpException.Kind.NETWORK && e.kind != NntpException.Kind.LIMIT) || now() + pause > until) throw e
				}
				Thread.sleep(pause)
				pause = minOf(5000, pause * 2)
				again()
			}
		}

		private fun folded(name: String) = Normalizer.normalize(name, Normalizer.Form.NFC).uppercase(Locale.ROOT)
		private const val NAMELESS = "download.bin"
		private val DOTS = Regex("[.\\s]+$")
		/** A name for a folder that every system accepts: the same as on the drive, see lib/dmid/drive/libraries.js. */
		private fun folderName(text: String, other: String): String {
			val name = Names.safe(text.take(200) + "/") { return other }.removeSuffix("_").replace(DOTS, "")
			return Names.safe(name) { return other }.takeIf { it.isNotEmpty() && it != NAMELESS } ?: other
		}
		private val ENDING = Regex("\\.[A-Za-z0-9]{1,10}$")
		/** The same name with a number, if it is taken. */
		private fun unique(name: String, taken: HashSet<String>, folder: Boolean): String {
			val ending = if(folder) "" else ENDING.find(name)?.value.orEmpty(); var out = name; var n = 2
			while(!taken.add(folded(out))) out = "${name.dropLast(ending.length)} (${n++})$ending"
			return out
		}
		/** The folders that a file of a library is in, below that of its section */
		private fun foldersOf(f: LibraryFile): List<String> = listOfNotNull(f.artist.takeIf { f.category == Category.MUSIC }?.let { folderName(it, "Unknown artist") }, f.series?.let { folderName(it, "Unknown") },
			f.season?.takeIf { f.series != null && f.category == Category.TV }?.let { if(it == 0) "Specials" else "Season %02d".format(Locale.ROOT, it) })
		private fun time(date: String?): Long = if(date == null) 0 else maxOf(0, (if(date.length == 10) LocalDate.parse(date).atTime(12, 0) else LocalDateTime.parse(date)).toInstant(ZoneOffset.UTC).toEpochMilli())

		private fun arrange(top: String, files: List<LibraryFile>): Arranged {
			val folders = LinkedHashMap<String, Folder>(); val nodes = HashMap<String, Node>(); val byName = HashMap<String, Folder>()
			val section = Folder(top).also { folders[top] = it }
			fun add(to: Folder, node: Node) {
				to.nodes.add(node)
				nodes[node.id] = node
			}
			// The folders come first, so that they are written as in the first file of the list that is in them.
			val within = files.map { f ->
				var parent = section; var path = ""
				for(name in foldersOf(f)) {
					path += "/" + folded(name)
					val above = parent
					parent = byName.getOrPut(path) {
						val own = unique(name, above.taken, true); val id = "${above.id}/$own"
						add(above, Node(id, own, true, 0, 0, null))
						Folder(id).also { folders[id] = it }
					}
				}
				Pair(f, parent)
			}
			// Which of two files with the same name gets a number does not depend on the order of the list, and is the same on the drive.
			for((_, f, parent) in within.map { (f, parent) -> Triple(f.link.short, f, parent) }.sortedBy { it.first }) {
				val own = unique(Normalizer.normalize(Names.safe(f.link.name) { NAMELESS }.ifEmpty { NAMELESS }, Normalizer.Form.NFC), parent.taken, false)
				add(parent, Node("${parent.id}/$own", own, false, f.link.length, time(f.date), f.link))
			}
			return Arranged(folders, nodes)
		}
	}
}
