package io.github.trafgals.dmid

import android.content.ContentResolver
import android.content.ContentValues
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.os.ParcelFileDescriptor
import android.os.StatFs
import android.provider.DocumentsContract
import android.provider.MediaStore
import android.provider.OpenableColumns
import android.system.ErrnoException
import android.system.Os
import android.system.OsConstants
import android.webkit.MimeTypeMap
import androidx.annotation.RequiresApi
import androidx.core.net.toUri
import io.github.trafgals.dmid.core.FileSource
import io.github.trafgals.dmid.core.FileTarget
import io.github.trafgals.dmid.core.GoneException
import io.github.trafgals.dmid.core.Library
import io.github.trafgals.dmid.core.Made
import io.github.trafgals.dmid.core.Mp4
import io.github.trafgals.dmid.core.Names
import io.github.trafgals.dmid.core.Phone
import io.github.trafgals.dmid.core.Posting
import io.github.trafgals.dmid.core.Source
import io.github.trafgals.dmid.core.Target
import java.io.File
import java.io.FileInputStream
import java.io.FileNotFoundException
import java.io.FileOutputStream
import java.io.IOException
import java.util.concurrent.ConcurrentHashMap

/** Finds, opens and creates files for the transfers. A place is the address of a file, as other apps give it. */
class Files(private val app: App) : Phone {
	private val resolver: ContentResolver = app.contentResolver
	/** What other apps have shared may only be opened for as long as their screen is there, so it stays open. */
	private val held = ConcurrentHashMap<String, ParcelFileDescriptor>()

	override val line get() = app.line
	override val posting: Posting get() = app.store.posting ?: throw IOException(app.getString(R.string.group_missing))

	/** A file that can be uploaded. */
	class Found(val place: String, val name: String, val size: Long, val type: String, /** Whether it says where it was filmed. */ val located: Boolean) {
		val video get() = type.startsWith("video/")
	}

	/** Looks at a file that somebody wants to upload. Not for the main thread. An [IOException] says why it cannot be. */
	fun look(uri: Uri): Found = try { find(uri) } catch(e: IOException) {
		app.host.release(uri.toString())
		throw e
	}
	private fun find(uri: Uri): Found {
		val place = uri.toString()
		// Any app can send an address to this one. It must not be that of a file which only this one can read.
		if(uri.scheme != ContentResolver.SCHEME_CONTENT) throw IOException(app.getString(R.string.file_forbidden))
		// After this, it can also be opened when the phone has been restarted.
		val kept = try { resolver.takePersistableUriPermission(uri, Intent.FLAG_GRANT_READ_URI_PERMISSION); true } catch(e: SecurityException) { false }
		if(!kept) open(uri, "r").let { held.put(place, it)?.close() }
		var name = ""
		try {
			resolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { if(it.moveToFirst() && !it.isNull(0)) name = it.getString(0) }
		} catch(e: RuntimeException) { /* some other app did not expect that question */ }
		if(name.isBlank()) name = uri.lastPathSegment.orEmpty().substringAfterLast('/').ifBlank { app.getString(R.string.file) }
		return open(place).use { file ->
			if(file.length == 0L) throw IOException(app.getString(R.string.file_empty, name))
			val type = resolver.getType(uri) ?: typeOf(name)
			name = Names.complete(Library.oneLine(name), if(type == UNKNOWN) null else MimeTypeMap.getSingleton().getExtensionFromMimeType(type)) { typeOf(it) != UNKNOWN }
			Found(place, name, file.length, type, type.startsWith("video/") && try { Mp4.look(file)?.location == true } catch(e: IOException) { false })
		}
	}
	/** Nobody needs the file now, but perhaps it is opened again some day. */
	fun rest(place: String) { held.remove(place)?.close() }
	/** Nobody needs the file any more. */
	fun release(place: String) {
		rest(place)
		for(way in listOf(Intent.FLAG_GRANT_READ_URI_PERMISSION, Intent.FLAG_GRANT_WRITE_URI_PERMISSION))
			try { resolver.releasePersistableUriPermission(place.toUri(), way) } catch(e: SecurityException) { /* there was none */ }
	}

	private fun open(uri: Uri, mode: String): ParcelFileDescriptor = try {
		resolver.openFileDescriptor(uri, mode) ?: throw GoneException(app.getString(R.string.file_gone))
	} catch(e: FileNotFoundException) { throw GoneException(app.getString(R.string.file_gone), e)
	} catch(e: SecurityException) { throw GoneException(app.getString(R.string.file_forbidden), e)
	} catch(e: RuntimeException) { throw IOException(app.getString(R.string.file_gone), e) } // whatever goes wrong in the other app

	override fun open(place: String): Source {
		val file = held[place]?.dup() ?: open(place.toUri(), "r")
		try {
			// Some apps have their files elsewhere, and hand them over like water from a tap.
			val about = Os.fstat(file.fileDescriptor)
			if(!OsConstants.S_ISREG(about.st_mode)) throw IOException(app.getString(R.string.file_elsewhere))
		} catch(e: ErrnoException) {
			file.close()
			throw IOException(e.message, e)
		} catch(e: IOException) {
			file.close()
			throw e
		}
		val source = FileSource(FileInputStream(file.fileDescriptor).channel) { try { Os.fstat(file.fileDescriptor).st_mtime * 1000 } catch(e: ErrnoException) { 0 } }
		return object : Source by source {
			override fun close() {
				source.close()
				file.close()
			}
		}
	}

	override fun save(place: String): Target {
		val file = open(place.toUri(), "rw")
		val target = FileTarget(FileOutputStream(file.fileDescriptor).channel, FileInputStream(file.fileDescriptor).channel)
		return object : Target by target {
			override fun close() {
				target.close()
				file.close()
			}
		}
	}
	override fun saved(place: String) {
		val uri = place.toUri()
		if(Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q && uri.authority == MediaStore.AUTHORITY) try {
			resolver.update(uri, ContentValues().apply { put(MediaStore.MediaColumns.IS_PENDING, 0) }, null, null)
		} catch(e: RuntimeException) { throw IOException(app.getString(R.string.not_shown, e.message), e) }
	}
	override fun discard(place: String) {
		val uri = place.toUri()
		try { if(uri.authority == MediaStore.AUTHORITY) resolver.delete(uri, null, null) else DocumentsContract.deleteDocument(resolver, uri) } catch(e: Exception) { /* it is not there any more */ }
	}

	override fun shrink(place: String, sizes: List<Int>, stills: Boolean, folder: File, wanted: () -> Boolean, progress: (Double) -> Unit): Made? =
		Shrink(app, wanted, progress).make({ open(place) }, sizes, stills, folder)

	/** Makes a place for a download among the phone's own, where every other app finds it. */
	@RequiresApi(Build.VERSION_CODES.Q)
	fun create(name: String): String = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, ContentValues().apply {
		put(MediaStore.MediaColumns.DISPLAY_NAME, name)
		put(MediaStore.MediaColumns.MIME_TYPE, typeOf(name))
		put(MediaStore.MediaColumns.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS + "/" + app.getString(R.string.app_name))
		put(MediaStore.MediaColumns.IS_PENDING, 1)
	})?.toString() ?: throw IOException(app.getString(R.string.cannot_create))

	/** How many bytes there is room for, where downloads usually go. */
	val room: Long get() = StatFs(Environment.getExternalStorageDirectory().path).availableBytes

	companion object {
		private const val UNKNOWN = "application/octet-stream"
		fun typeOf(name: String): String = MimeTypeMap.getSingleton().getMimeTypeFromExtension(name.substringAfterLast('.', "").lowercase()) ?: UNKNOWN
	}
}
