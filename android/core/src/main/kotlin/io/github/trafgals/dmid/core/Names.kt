package io.github.trafgals.dmid.core

import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.io.OutputStream

/** What files are called. */
object Names {
	/** A name that can be that of a file on any phone or computer. Empty if nothing is left of it. */
	fun safe(name: String): String {
		val clean = Library.oneLine(name).replace(Regex("[\\\\/:*?\"<>|\\x00-\\x1f]"), "_").trim('.', ' ')
		if(clean.isEmpty()) return ""
		val ending = clean.substringAfterLast('.', "").takeIf { it.length in 1..10 && it.length < clean.length - 1 }?.let { ".$it" } ?: ""
		return clean.dropLast(ending.length).take(120) + ending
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
	val new = File.createTempFile("$name.", NEW, parentFile)
	try {
		FileOutputStream(new).use {
			write(it)
			if(safe) it.fd.sync()
		}
		if(!new.renameTo(this)) throw IOException("Cannot write $this")
	} finally { new.delete() }
}
/** The ending of files that are not finished. If the app has ended meanwhile, they stay behind. */
internal const val NEW = ".new"
