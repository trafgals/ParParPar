package io.github.trafgals.dmid.core

import java.io.File
import java.io.IOException
import java.security.MessageDigest

/** A later version of this app. [details] say what is new. */
class Update(val version: String, val sha256: String, val link: Link, val title: String, val details: List<Pair<String, String>>)

/** New versions of the app, from a library of whoever makes it. The same as lib/dmid/updates.js. docs/dmid/PROTOCOL.md section 11. */
object Updates {
	internal val VERSION = Regex("\\d{1,6}(\\.\\d{1,6}){0,3}")

	/** Less than 0 if [a] is older than [b]. */
	fun compare(a: String, b: String): Int {
		val x = a.split('.'); val y = b.split('.')
		for(i in 0 until maxOf(x.size, y.size)) {
			val n = (x.getOrNull(i)?.toIntOrNull() ?: 0).compareTo(y.getOrNull(i)?.toIntOrNull() ?: 0)
			if(n != 0) return n
		}
		return 0
	}
	/** The newest version for this [system] that is later than [version], or null. */
	fun newest(library: Library, system: String, version: String): Update? = library.files.filter { f -> f.release?.system == system && compare(f.release.version, version) > 0 }
		.maxWithOrNull { a, b -> compare(a.release!!.version, b.release!!.version) }?.let { Update(it.release!!.version, it.release.sha256, it.link, it.title, it.details) }

	private fun hashOf(file: File): String {
		val hash = MessageDigest.getInstance("SHA-256"); val part = ByteArray(65536)
		file.inputStream().use { while(true) hash.update(part, 0, it.read(part).also { n -> if(n < 0) return@use }) }
		return hash.digest().joinToString("") { "%02x".format(it) }
	}
	/**
	 * Whether a [file] that was downloaded is the one that the maker of the app has signed. If not, it is deleted: whoever has
	 * the link of the library can post something else in its place.
	 */
	fun prove(update: Update, file: File) {
		if(hashOf(file) == update.sha256) return
		file.delete()
		throw IOException("The new version is not the file that its maker has signed, so it was deleted")
	}
}
