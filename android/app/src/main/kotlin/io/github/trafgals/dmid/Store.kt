package io.github.trafgals.dmid

import android.content.Context
import android.content.SharedPreferences
import androidx.core.content.edit
import io.github.trafgals.dmid.core.AnyLink
import io.github.trafgals.dmid.core.Library
import io.github.trafgals.dmid.core.LibraryLink
import io.github.trafgals.dmid.core.Link
import io.github.trafgals.dmid.core.LinkException
import io.github.trafgals.dmid.core.Posting
import io.github.trafgals.dmid.core.Server
import io.github.trafgals.dmid.core.Shape
import org.json.JSONArray

/** Settings and links, in storage that only this app can read. */
class Store(context: Context) {
	private val prefs: SharedPreferences = context.getSharedPreferences("dmid", Context.MODE_PRIVATE)

	val server: Server?
		get() = try {
			prefs.getString("host", null)?.let {
				Server(it, prefs.getInt("port", 563), prefs.getBoolean("tls", true), prefs.getString("user", "")!!,
					prefs.getString("pass", "")!!, prefs.getInt("connections", DEFAULT_CONNECTIONS))
			}
		} catch(e: IllegalArgumentException) { null }
	fun save(s: Server) = prefs.edit {
		putString("host", s.host)
		putInt("port", s.port)
		putBoolean("tls", s.tls)
		putString("user", s.user)
		putString("pass", s.pass)
		putInt("connections", s.connections)
	}

	/** The newsgroups to post to, as they were entered. */
	var groups: String
		get() = prefs.getString("groups", "")!!
		set(text) = prefs.edit { putString("groups", text) }
	/** Where uploads go to. Null as long as there is no newsgroup to post to. */
	val posting: Posting? get() = groups(groups)?.takeIf { it.isNotEmpty() }?.let { Posting(it) }

	/** Whether uploads and downloads may use mobile data. */
	var mobile: Boolean
		get() = prefs.getBoolean("mobile", false)
		set(on) = prefs.edit { putBoolean("mobile", on) }
	/** How many days there are between two checks of an upload. 0: there are none, unless somebody asks for one. */
	var every: Int
		get() = prefs.getInt("every", 14)
		set(days) = prefs.edit { putInt("every", days) }
	/** Whether to ask for a place for each download. */
	var ask: Boolean
		get() = prefs.getBoolean("ask", false)
		set(on) = prefs.edit { putBoolean("ask", on) }

	/** What was chosen for the last upload, and so is offered for the next one. */
	var sizes: List<Int>
		get() = prefs.getString("sizes", "480")!!.split(",").mapNotNull { it.toIntOrNull() }
		set(all) = prefs.edit { putString("sizes", all.joinToString(",")) }
	var stills: Boolean
		get() = prefs.getBoolean("stills", true)
		set(on) = prefs.edit { putBoolean("stills", on) }
	var repair: Int
		get() = prefs.getInt("repair", Shape.ORIGINAL.groupRepair)
		set(n) = prefs.edit { putInt("repair", n) }

	/** The languages that somebody has chosen in a film: of the sound, and of subtitles, which is empty for none. Null if they never have. */
	var sound: String?
		get() = prefs.getString("sound", null)
		set(language) = prefs.edit { putString("sound", language) }
	var subtitles: String?
		get() = prefs.getString("subtitles", null)
		set(language) = prefs.edit { putString("subtitles", language) }

	/** The library that new versions of this app come from. Empty: from nowhere. Null: from where this app was made to look. */
	var updates: String?
		get() = prefs.getString("updates", null)
		set(link) = prefs.edit { putString("updates", link) }
	/** When it was looked for a new version, in milliseconds. */
	var looked: Long
		get() = prefs.getLong("looked", 0)
		set(time) = prefs.edit { putLong("looked", time) }

	/** Whether what earlier versions of this app knew was taken over. See [io.github.trafgals.dmid.core.Keeper.recall]. */
	var recalled: Boolean
		get() = prefs.getBoolean("recalled", false)
		set(done) = prefs.edit { putBoolean("recalled", done) }

	/** The libraries that other apps can see. See [LibrariesProvider]. */
	var shown: List<LibraryLink>
		get() = links("shown").filterIsInstance<LibraryLink>()
		set(links) = keep("shown", links)
	private fun links(key: String) = JSONArray(prefs.getString(key, "[]")).let { a -> (0 until a.length()).mapNotNull { try { Link.parseAny(a.getString(it)) } catch(e: LinkException) { null } } }
	private fun keep(key: String, links: List<AnyLink>) = prefs.edit { putString(key, JSONArray(links.map { it.canonical() }).toString()) }

	/** Links opened before, the latest first. */
	var recent: List<AnyLink> = links("recent")
		private set(links) {
			field = links
			keep("recent", links)
		}

	/**
	 * [title] is what the library calls it that it was opened from. The same file can be in several libraries, and
	 * its own link knows nothing of them, so this only counts until it is opened from somewhere else. Returns the
	 * links that are too old to be remembered.
	 */
	fun opened(link: AnyLink, title: String? = null): List<AnyLink> {
		if(title != null) setTitle(link, title) else prefs.edit { remove("title " + link.id) }
		val all = listOf(link) + recent.filter { it.id != link.id }
		recent = all.take(200)
		return all.drop(200).onEach(::forget)
	}
	fun remove(link: AnyLink) {
		recent = recent.filter { it.id != link.id }
		forget(link)
	}
	private fun forget(link: AnyLink) = prefs.edit { for(key in listOf("at ", "of ", "when ", "title ", "revision ")) remove(key + link.id) }

	/** What to call it. Empty if it has no name. */
	fun title(link: AnyLink): String = prefs.getString("title " + link.id, null) ?: Library.oneLine(link.name)
	fun setTitle(link: AnyLink, title: String) = prefs.edit { putString("title " + link.id, title) }

	/** The newest list that was seen, which saves looking for it from the start. */
	fun revision(link: LibraryLink): Int = prefs.getInt("revision " + link.id, 0)
	fun setRevision(link: LibraryLink, n: Int) = prefs.edit { putInt("revision " + link.id, n) }

	/** Where the viewer stopped on this phone, in milliseconds. See [App.position]. */
	fun position(link: Link): Long = prefs.getLong("at " + link.id, 0)
	/** When that was, in seconds as in [io.github.trafgals.dmid.core.Entry]. */
	fun stopped(link: Link): Long = prefs.getLong("when " + link.id, 0)
	/** How long it is, in milliseconds. 0 until it was played. */
	fun duration(link: Link): Long = prefs.getLong("of " + link.id, 0)
	/** How much of it was watched, from 0 to 1. */
	fun watched(link: Link): Float = duration(link).let { if(it > 0) (position(link).toFloat() / it).coerceIn(0f, 1f) else 0f }
	fun setPosition(link: Link, at: Long, duration: Long) = prefs.edit {
		putLong("at " + link.id, at)
		// As long as nobody knows how long it is, the diary does not hear of it either. Then this must not count as newer.
		if(duration > 0) {
			putLong("when " + link.id, System.currentTimeMillis() / 1000)
			putLong("of " + link.id, duration)
		}
	}

	companion object {
		const val DEFAULT_CONNECTIONS = 8

		/** The names of newsgroups in a text, separated with commas or spaces. Null if one of them cannot be one. */
		fun groups(text: String): List<String>? = text.split(Regex("[,\\s]+")).filter { it.isNotEmpty() }.takeIf { all -> all.all { Regex("[A-Za-z0-9][A-Za-z0-9+_.-]*").matches(it) } }
	}
}
