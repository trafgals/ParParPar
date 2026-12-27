package io.github.trafgals.dmid.core

import java.util.concurrent.CancellationException
import java.util.concurrent.ExecutionException
import java.util.concurrent.FutureTask
import java.util.concurrent.TimeUnit
import java.util.concurrent.TimeoutException
import kotlin.concurrent.thread
import org.json.JSONArray
import org.json.JSONObject

private const val MAX_ENTRIES = 10_000
private const val MAX_PAGE = 2L shl 20
private const val MAX_PAGE_TEXT = 4 shl 20
private const val MAX_DEPTH = 6
private const val MAX_NAME = 255
private const val MAX_PATH = 4000
private const val MAX_TOTAL = 1L shl 40
private const val MAX_BYTES = 9007199254740991 // the largest number that JSON and JavaScript know for sure

/**
 * Whole folders in a library, with any number of files. Their list is divided into pages, and only those on the way to
 * what somebody looks at are read. The same as lib/dmid/tree.js, and docs/dmid/PROTOCOL.md section 8, "Folders".
 * Reading takes a moment, and ends if it is no longer `wanted`.
 */
class Folders private constructor(private val top: Top, private val pages: Pages) {
	/** What a catalogue says about the list: how many [entries] there are, which are folders and [files], and how large all of these are. */
	internal class Top(val link: Link, val hash: String, val entries: Long, val files: Long, val bytes: Long)

	/**
	 * A file or folder in the folder [path], which is empty for the topmost one. [ordinal] is its number in the whole list,
	 * and [time] when it was changed, in seconds since 1970, or 0. A folder has no [link], and neither has an empty file.
	 */
	class Item(val ordinal: Long, val path: String, val name: String, val folder: Boolean, val length: Long, val time: Long, val link: Link?) {
		/** Its own path, if it is a folder */
		val inside: String get() = if(path.isEmpty()) name else "$path/$name"
	}
	/** Some of the [items] that were asked for. [next]: the number with which it goes on, or null if that was all. */
	class Some(val items: List<Item>, val next: Long?)

	val files: Long get() = top.files
	val bytes: Long get() = top.bytes
	/** Stands for all that is in it. */
	val hash: String get() = top.hash

	/** What has this name in a folder, or null. [anyCase]: A-Z and a-z are the same, if there is none that fits exactly. */
	fun find(path: String, name: String, pool: Pool, wanted: () -> Boolean, anyCase: Boolean = false): Item? {
		// All that differ only in that are next to each other.
		val folded = fold(name); val first = if(anyCase) String(CharArray(folded.length) { folded[it].let { c -> if(c in 'a'..'z') c - 32 else c } }) else name
		var i = seek(path, first, pool, wanted); var other: Item? = null
		while(i < top.entries) {
			val item = item(i++, pool, wanted)
			if(item.path != path || fold(item.name) != folded) break
			if(item.name == name) return item
			if(!anyCase) return null
			other = other ?: item
		}
		return other
	}

	/** Up to [count] things in a folder, from number [from] on, or from its beginning. */
	fun list(path: String, from: Long?, count: Int, pool: Pool, wanted: () -> Boolean): Some {
		val found = ArrayList<Item>(); var i = from ?: seek(path, "", pool, wanted)
		while(found.size < count && i < top.entries) {
			// Whoever reads one part wants the rest of the folder too.
			val (page, start) = down(pool, wanted, { index, before -> index.pageAt(i - before) }) { it == path }
			while(i - start < page.count && found.size < count) {
				val n = (i - start).toInt()
				if(page.folderOf(n) != path) return Some(found, null)
				found.add(page.item(n, start, path))
				i++
			}
		}
		return Some(found, i.takeIf { it < top.entries && item(it, pool, wanted).path == path })
	}

	/**
	 * Looks in a folder, and in all folders in it, for what has all of these [words] in its path, and at least one of them
	 * in its name. They are in small letters. A list can be very long, so this stops after [time] milliseconds.
	 */
	fun search(path: String, words: List<String>, from: Long?, most: Int, time: Long, pool: Pool, wanted: () -> Boolean): Some {
		val found = ArrayList<Item>(); val until = now() + time; var i = from ?: seek(path, "", pool, wanted); var looked = 0
		while(i < top.entries) {
			val (page, start) = down(pool, wanted, { index, before -> index.pageAt(i - before) }) { inside(it, path) }
			while(i - start < page.count) {
				val n = (i - start).toInt(); val here = page.folderOf(n)
				if(!inside(here, path)) {
					// "a b" is between "a" and "a/b".
					if(here > "$path/") return Some(found, null)
				} else {
					if(found.size == most || (looked % 256 == 255 && now() > until)) return Some(found, i)
					looked++
					val name = page.names[n].lowercase(); val whole = here.substring(path.length).lowercase() + "/" + name
					if(words.any { it in name } && words.all { it in whole }) found.add(page.item(n, start, here))
				}
				i++
			}
		}
		return Some(found, null)
	}
	/**
	 * What can be played in a folder, one after the other: [files] in the order in which they are shown. A very long folder
	 * is not read at once. Then more of it begins with number [next]. [place]: the word for a folder, and [nameless] for a
	 * file that has no name.
	 */
	class Beside private constructor(val files: List<LibraryFile>, private val paths: List<String>, private val folders: Folders?, private val path: String, val next: Long?, private val place: String, private val nameless: String) {
		/** What comes after a file. Null if there is nothing, or if it was not read yet. */
		fun after(link: Link): LibraryFile? = files.getOrNull(files.indexOfFirst { it.link.id == link.id }.let { if(it < 0) it else it + 1 })
		/** The folder that a file is in, as the list calls it. Null if it is not one of these. */
		fun folderOf(link: Link): String? = paths.getOrNull(files.indexOfFirst { it.link.id == link.id })
		/** The same with more files behind, unless there are none in the next [most] things of the folder. */
		fun further(most: Int, pool: Pool, wanted: () -> Boolean): Beside {
			val new = ArrayList<Item>(); var at = next; var looked = 0
			while(at != null && new.isEmpty() && looked < most) {
				val some = folders!!.list(path, at, STEP, pool, wanted)
				some.items.filterTo(new, ::canPlay)
				looked += some.items.size
				at = some.next
			}
			return Beside(files + new.map { file(it, place, nameless) }, paths + new.map { it.path }, folders, path, at, place, nameless)
		}

		companion object {
			fun of(items: List<Item>, folders: Folders, path: String, next: Long?, place: String, nameless: String) =
				items.filter(::canPlay).let { all -> Beside(all.map { file(it, place, nameless) }, all.map { it.path }, folders, path, next, place, nameless) }
			/** What is around a file in its folder. Nobody has to have looked at that before. [NONE] if the file is not there any more */
			fun around(link: Link, folders: Folders, path: String, place: String, nameless: String, pool: Pool, wanted: () -> Boolean): Beside {
				val here = folders.find(path, link.name, pool, wanted)?.takeIf { it.link?.id == link.id } ?: return NONE
				val some = folders.list(path, maxOf(folders.seek(path, "", pool, wanted), here.ordinal - BEFORE), STEP, pool, wanted)
				return of(some.items, folders, path, some.next, place, nameless)
			}
			val NONE = Beside(listOf(), listOf(), null, "", null, "", "")
			private const val STEP = 1000
			private const val BEFORE = 200
			fun canPlay(i: Item) = i.link != null && (Names.isVideo(i.name) || Names.isSound(i.name))
			private fun file(i: Item, place: String, nameless: String) =
				LibraryFile(i.link!!, Library.oneLine(i.name).ifEmpty { nameless }, null, if(i.path.isEmpty()) listOf() else listOf(Pair(place, Library.oneLine(i.path))), 0)
		}
	}

	private fun inside(path: String, folder: String) = folder.isEmpty() || path == folder || path.startsWith("$folder/")

	/** The number of the first entry that is not before this one. Without a [name]: of the first in the folder */
	private fun seek(path: String, name: String, pool: Pool, wanted: () -> Boolean): Long {
		val (page, start) = down(pool, wanted, { index, _ -> index.pageFor(path, name) }) { name.isEmpty() && it == path }
		return start + page.seek(path, name)
	}
	private fun item(ordinal: Long, pool: Pool, wanted: () -> Boolean): Item {
		val (page, start) = down(pool, wanted, { index, before -> index.pageAt(ordinal - before) }) { false }
		return (ordinal - start).toInt().let { page.item(it, start, page.folderOf(it)) }
	}

	/**
	 * Goes down to a page of files, and says how many entries there are before it. [choose] tells which way, and [ahead]
	 * which of the pages behind it to read as well, by the folder that they begin in.
	 */
	private fun down(pool: Pool, wanted: () -> Boolean, choose: (index: Page, before: Long) -> Int, ahead: (String) -> Boolean): Pair<Page, Long> {
		var start = 0L; var page = pages.get(top.link, top.hash, top.entries, pool, wanted); var depth = 0
		while(true) {
			val all = page.pages ?: return Pair(page, start)
			if(depth++ == MAX_DEPTH) throw LibraryException("The list of this library is nested too deeply")
			val i = choose(page, start); val next = all[i]
			for(p in all.subList(i + 1, minOf(all.size, i + 1 + AHEAD)).takeWhile { ahead(it.path) }) pages.fetch(p, pool, wanted)
			start += page.starts[i]
			page = pages.get(next.link, next.hash, next.entries, pool, wanted)
		}
	}

	/** A page of an index. [path] and [name] are those of its first entry. */
	internal class Below(val path: String, val name: String, val entries: Long, val link: Link, val hash: String)

	/** A page of files, or an index if it has [pages]. */
	internal class Page(raw: JSONObject) {
		var pages: List<Below>? = null
			private set
		/** How many entries come before each page */
		val starts: LongArray
		var count = 0L
			private set
		private val links: List<Link>
		private val paths: Array<String> // of the folders
		private val froms: IntArray // the first entry in each of them
		val names: Array<String>
		private val sizes: LongArray // -1 for a folder
		private val times: LongArray
		private val places: LongArray // in the upload
		private val uploads: IntArray

		init {
			val below = raw.optJSONArray("pages")
			if(below != null) {
				need(below.length() in 1..MAX_ENTRIES)
				val all = ArrayList<Below>(below.length())
				starts = LongArray(below.length())
				for(i in 0 until below.length()) {
					val p = need(below.optJSONArray(i)); val path = need(path(p.opt(0))); val name = need(name(p.opt(1))); val entries = need(count(p.opt(2), MAX_TOTAL)); val before = all.lastOrNull()
					need(entries > 0 && (before == null || compare(before.path, before.name, path, name) < 0))
					starts[i] = count
					count += entries
					all.add(Below(path, name, entries, need(link(p.opt(3), MAX_PAGE)), need((p.opt(4) as? String)?.takeIf(HASH::matches))))
				}
				pages = all
				links = listOf()
				paths = arrayOf()
				froms = IntArray(0)
				names = arrayOf()
				sizes = LongArray(0)
				times = LongArray(0)
				places = LongArray(0)
				uploads = IntArray(0)
			} else {
				starts = LongArray(0)
				val folders = need(raw.optJSONArray("folders")); val texts = raw.optJSONArray("links") ?: JSONArray()
				need(folders.length() in 1..MAX_ENTRIES && texts.length() <= MAX_ENTRIES)
				links = List(texts.length()) { need(link(texts.opt(it), MAX_BYTES)) }
				val lists = List(folders.length()) { i -> need(folders.optJSONObject(i)?.optJSONArray("entries")).also { need(it.length() in 1..MAX_ENTRIES) } }
				val all = lists.sumOf { it.length() }
				need(all <= MAX_ENTRIES)
				paths = Array(lists.size) { need(path(folders.getJSONObject(it).opt("path"))) }
				froms = IntArray(lists.size)
				names = Array(all) { "" }
				sizes = LongArray(all)
				times = LongArray(all)
				places = LongArray(all)
				uploads = IntArray(all)
				var n = 0; var upload = -1; var at = 0L
				for((f, list) in lists.withIndex()) {
					froms[f] = n
					for(i in 0 until list.length()) {
						val e = need(list.optJSONArray(i)); val name = need(name(e.opt(0)))
						// Within a folder, or from one to the next
						need(n == 0 || compare(paths[if(i == 0) f - 1 else f], names[n - 1], paths[f], name) < 0)
						names[n] = name
						times[n] = if(e.length() > 2) need(count(e.opt(2), MAX_TOTAL)) else 0
						need(e.length() > 1)
						sizes[n] = if(e.isNull(1)) -1 else need(count(e.opt(1), MAX_BYTES))
						if(sizes[n] > 0) { // or it is nowhere
							// Without a place, a file comes right behind the one before it.
							if(e.length() > 3) {
								upload = need(count(e.opt(3), links.size - 1L)).toInt()
								at = if(e.length() > 4) need(count(e.opt(4), MAX_BYTES)) else 0
							}
							need(upload >= 0 && at <= links[upload].length - sizes[n])
							uploads[n] = upload
							places[n] = at
							at += sizes[n]
						}
						n++
					}
				}
				count = all.toLong()
			}
		}

		fun folderOf(i: Int): String = paths[last(paths.size) { froms[it] <= i }]
		fun item(i: Int, start: Long, path: String) = Item(start + i, path, names[i], sizes[i] < 0, maxOf(0, sizes[i]), times[i], if(sizes[i] > 0) links[uploads[i]].part(places[i], sizes[i], names[i]) else null)
		/** The number of the first entry that is not before this one */
		fun seek(path: String, name: String): Long {
			val f = paths.indices.firstOrNull { paths[it] >= path } ?: return count
			if(paths[f] != path || name.isEmpty()) return froms[f].toLong()
			val end = if(f + 1 < froms.size) froms[f + 1] else names.size
			return ((froms[f] until end).firstOrNull { compare(path, names[it], path, name) >= 0 } ?: end).toLong()
		}
		/** The number of the last page that does not begin behind this one, or behind the start of the folder */
		fun pageFor(path: String, name: String): Int = pages!!.let { all -> last(all.size) { if(name.isEmpty()) all[it].path < path else compare(all[it].path, all[it].name, path, name) <= 0 } }
		fun pageAt(ordinal: Long): Int = last(starts.size) { starts[it] <= ordinal }
		/** The last number for which something is true that is true for all before it too. 0 if it is for none. */
		private inline fun last(size: Int, right: (Int) -> Boolean): Int {
			var low = 0; var high = size - 1
			while(low < high) {
				val mid = (low + high + 1) / 2
				if(right(mid)) low = mid else high = mid - 1
			}
			return low
		}

		private fun need(right: Boolean) { if(!right) throw LibraryException("A page of the list of this library makes no sense") }
		private fun <T : Any> need(thing: T?): T = thing ?: throw LibraryException("A page of the list of this library makes no sense")
	}

	/** Those that were read, the one that was used last at the end */
	internal class Pages {
		private val tasks = object : LinkedHashMap<String, FutureTask<Page>>(16, .75f, true) {}
		private var kept = 0L

		/** What another thread is reading already is only read once. */
		fun get(link: Link, hash: String, entries: Long, pool: Pool, wanted: () -> Boolean): Page {
			while(true) {
				val (task, own) = task(link, hash, entries, pool, wanted)
				if(own) task.run()
				try {
					while(true) {
						if(!wanted()) throw CancellationException()
						try { return task.get(200, TimeUnit.MILLISECONDS) } catch(e: TimeoutException) { /* look at wanted() again */ }
					}
				} catch(e: ExecutionException) {
					// The other one does not want it any more.
					if(e.cause is CancellationException && !own && wanted()) continue
					throw e.cause!!
				}
			}
		}
		/** Reads a page for later. */
		fun fetch(p: Below, pool: Pool, wanted: () -> Boolean) {
			val (task, own) = task(p.link, p.hash, p.entries, pool, wanted)
			if(own) thread(isDaemon = true, name = "dmid") { task.run() }
		}
		private fun task(link: Link, hash: String, entries: Long, pool: Pool, wanted: () -> Boolean): Pair<FutureTask<Page>, Boolean> = synchronized(tasks) {
			tasks[hash]?.let { return Pair(it, false) }
			lateinit var task: FutureTask<Page>
			task = FutureTask {
				try {
					read(link, hash, entries, pool, wanted).also { page -> synchronized(tasks) {
						kept += page.size
						for((other, t) in tasks.entries.toList()) if(kept > KEEP && other != hash && t.isDone) {
							tasks.remove(other)
							kept -= t.get().size
						}
					} }
				} catch(e: Throwable) {
					synchronized(tasks) { if(tasks[hash] === task) tasks.remove(hash) }
					// Whoever still waits for it has to know that nothing is wrong.
					throw if(wanted()) e else CancellationException()
				}
			}
			tasks[hash] = task
			Pair(task, true)
		}
		private val Page.size get() = pages?.size ?: count.toInt()
		private fun read(link: Link, hash: String, entries: Long, pool: Pool, wanted: () -> Boolean): Page = try {
			val data = Library.listed(link, hash, "A page of the list of this library", pool, wanted)
			val page = Page(Library.unzip(data, MAX_PAGE_TEXT)?.let(Library::json) ?: throw LibraryException("A page of the list of this library cannot be read"))
			// Or the numbers of all entries behind it would be wrong.
			if(page.count != entries) throw LibraryException("A page of the list of this library has not the length that it should have")
			page
		} catch(e: OutOfMemoryError) { throw LibraryException("This library is too large for the memory of this phone") }
	}

	companion object {
		private const val KEEP = 60_000 // entries in memory, about 15 MB
		private const val AHEAD = 2 // pages to read ahead in a long folder
		private val HASH = Regex("[0-9a-f]{64}")

		/** What a catalogue says about its folders. Null if there are none, or if that makes no sense. [before]: those of an earlier one, most of whose pages are still the same. */
		internal fun parse(raw: JSONObject?, before: Folders?): Folders? {
			if(raw == null) return null
			val entries = count(raw.opt("entries"), MAX_TOTAL)?.takeIf { it > 0 } ?: return null; val hash = (raw.opt("sha256") as? String)?.takeIf(HASH::matches) ?: return null
			val link = link(raw.opt("link"), MAX_PAGE) ?: return null; fun said(key: String) = count(raw.opt(key), 9007199254740991) ?: 0
			return Folders(Top(link, hash, entries, minOf(said("files"), entries), said("bytes")), before?.pages ?: Pages())
		}

		// Entries are sorted by the path of their folder, and in that by name without regard to A-Z and a-z. Kotlin compares by UTF-16 units too.
		private fun fold(name: String) = if(name.none { it in 'A'..'Z' }) name else String(CharArray(name.length) { name[it].let { c -> if(c in 'A'..'Z') c + 32 else c } })
		internal fun compare(pathA: String, nameA: String, pathB: String, nameB: String): Int {
			val paths = if(pathA == pathB) 0 else pathA.compareTo(pathB)
			return if(paths != 0) paths else fold(nameA).compareTo(fold(nameB)).let { if(it != 0) it else nameA.compareTo(nameB) }
		}

		private fun count(n: Any?, most: Long): Long? = (n as? Number)?.toDouble()?.takeIf { it >= 0 && it <= most && it % 1 == 0.0 }?.toLong()
		private fun link(text: Any?, most: Long): Link? = try { (text as? String)?.let(Link::parse)?.takeIf { it.length <= most } } catch(e: LinkException) { null }
		private fun name(s: Any?): String? = (s as? String)?.takeIf(::isName)
		private fun path(s: Any?): String? = (s as? String)?.takeIf { it.length <= MAX_PATH && (it.isEmpty() || it.split('/').all(::isName)) }
		private fun isName(s: String): Boolean {
			if(s.isEmpty() || s == "." || s == ".." || s.length > MAX_NAME) return false
			var bytes = 0; var i = 0
			while(i < s.length) {
				val c = s[i++]
				if(c < ' ' || c == '\u007f' || c == '/' || c.isLowSurrogate()) return false
				if(c.isHighSurrogate()) {
					if(i == s.length || !s[i++].isLowSurrogate()) return false
					bytes += 4
				} else bytes += if(c < '\u0080') 1 else if(c < '\u0800') 2 else 3
			}
			return bytes <= MAX_NAME
		}
	}
}
