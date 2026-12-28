package io.github.trafgals.dmid.core

import java.io.File
import java.io.FileOutputStream
import java.io.OutputStream
import java.nio.file.Files
import java.nio.file.StandardCopyOption

/** What files are called. */
object Names {
	private val SOUND = Regex("\\.(mp3|m4a|m4b|aac|wav|flac|ogg|oga|opus)$", RegexOption.IGNORE_CASE)
	/** What Windows takes for a device, with any ending. The same as in lib/dmid/link.js. */
	private val DEVICE = Regex("(con|prn|aux|nul|(com|lpt)[0-9\u00b9\u00b2\u00b3]) *(\\..*)?", RegexOption.IGNORE_CASE)
	/** As in lib/dmid/link.js: ".mp3" is a name without an ending, and "con.mp3" is none at all. */
	private fun plain(name: String) = Library.oneLine(name).trim('.', ' ').takeUnless(DEVICE::matches).orEmpty()
	/** Whether a file with this name is music, or somebody who talks: for those there are albums, and nothing to see. The same as in lib/dmid/media.js. */
	fun isSound(name: String): Boolean = SOUND.containsMatchIn(plain(name))
	private val VIDEO = Regex("\\.(mp4|m4v|mov|webm|mkv|m?ts|m2ts|avi|mpe?g|ogv|mxf|wmv|asf|flv|3gp|dv|vob|insv|lrv|mjpe?g|h26[45]|hevc)$", RegexOption.IGNORE_CASE)
	/** Whether a file with this name is a video. */
	fun isVideo(name: String): Boolean = VIDEO.containsMatchIn(plain(name))

	/** A name that can be that of a file on any phone or computer. Empty if nothing is left of it. */
	fun safe(name: String): String = safe(name) { "_$it" }
	/** [device]: what to call it instead, if it has the name of a device. */
	internal inline fun safe(name: String, device: (String) -> String): String {
		val clean = Library.oneLine(name).replace(Regex("[\\\\/:*?\"<>|\\x00-\\x1f]"), "_").trim('.', ' ')
		if(clean.isEmpty()) return ""
		val name = if(DEVICE.matches(clean)) device(clean) else clean
		val ending = name.substringAfterLast('.', "").takeIf { it.length in 1..10 && it.length < name.length - 1 }?.let { ".$it" } ?: ""
		// There is room for 255 bytes. Whoever saves it may want to add something, such as a number.
		return name.dropLast(ending.length).within(200 - ending.toByteArray().size) + ending
	}
	/** As much of its beginning as takes up so many bytes. No character is cut in two. */
	private fun String.within(bytes: Int): String {
		var end = 0; var used = 0
		while(end < length) {
			val c = codePointAt(end)
			used += if(c < 0x80) 1 else if(c < 0x800) 2 else if(c < 0x10000) 3 else 4
			if(used > bytes) break
			end += Character.charCount(c)
		}
		return substring(0, end)
	}

	/**
	 * Whoever gets a file can only go by its name. If that does not say what is in it, which [known] tells, it gets the
	 * [ending] that is usual for such a file, if there is one.
	 */
	fun complete(name: String, ending: String?, known: (String) -> Boolean): String = if(ending.isNullOrEmpty() || known(name)) name else "$name.$ending"
}

/**
 * Writes a file in one step, so that there is always one that is whole. Several threads may do so at the same time: then
 * the last one counts. [safe]: it is still there if the phone runs out of power right afterwards.
 */
fun File.replace(safe: Boolean = false, write: (OutputStream) -> Unit) {
	val new = File.createTempFile("file", NEW, absoluteFile.parentFile)
	try {
		FileOutputStream(new).use {
			write(it)
			if(safe) it.fd.sync()
		}
		Files.move(new.toPath(), toPath(), StandardCopyOption.ATOMIC_MOVE)
	} finally { new.delete() }
}
/** The ending of files that are not finished. If the app has ended meanwhile, they stay behind. */
internal const val NEW = ".new"
