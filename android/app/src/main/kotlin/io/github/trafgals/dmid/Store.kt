package io.github.trafgals.dmid

import android.content.Context
import io.github.trafgals.dmid.core.Link
import io.github.trafgals.dmid.core.LinkException
import io.github.trafgals.dmid.core.Server
import org.json.JSONArray

/** Settings and links, in storage that only this app can read. */
class Store(context: Context) {
	private val prefs = context.getSharedPreferences("dmid", Context.MODE_PRIVATE)

	val server: Server?
		get() = try {
			prefs.getString("host", null)?.let {
				Server(it, prefs.getInt("port", 563), prefs.getBoolean("tls", true), prefs.getString("user", "")!!,
					prefs.getString("pass", "")!!, prefs.getInt("connections", DEFAULT_CONNECTIONS))
			}
		} catch(e: IllegalArgumentException) { null }
	fun save(s: Server) = prefs.edit().run {
		putString("host", s.host)
		putInt("port", s.port)
		putBoolean("tls", s.tls)
		putString("user", s.user)
		putString("pass", s.pass)
		putInt("connections", s.connections)
		apply()
	}

	/** Links opened before, the latest first. */
	var recent: List<Link>
		get() {
			val a = JSONArray(prefs.getString("recent", "[]"))
			return (0 until a.length()).mapNotNull { try { Link.parse(a.getString(it)) } catch(e: LinkException) { null } }
		}
		private set(links) = prefs.edit().putString("recent", JSONArray(links.map { it.canonical() }).toString()).apply()

	fun opened(link: Link) {
		val all = listOf(link) + recent.filter { it.id != link.id }
		recent = all.take(200)
		all.drop(200).forEach(::forget)
	}
	fun remove(link: Link) {
		recent = recent.filter { it.id != link.id }
		forget(link)
	}
	private fun forget(link: Link) = prefs.edit().remove("at " + link.id).apply()

	/** Where the viewer stopped, in milliseconds. */
	fun position(link: Link): Long = prefs.getLong("at " + link.id, 0)
	fun setPosition(link: Link, at: Long) = prefs.edit().putLong("at " + link.id, at).apply()

	companion object { const val DEFAULT_CONNECTIONS = 8 }
}
