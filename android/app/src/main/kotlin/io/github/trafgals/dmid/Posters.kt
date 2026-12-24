package io.github.trafgals.dmid

import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.media.MediaMetadataRetriever
import android.media.ThumbnailUtils
import android.os.Build
import android.util.LruCache
import android.util.Size
import android.widget.ImageView
import androidx.core.graphics.scale
import androidx.core.net.toUri
import io.github.trafgals.dmid.core.AnyLink
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.security.MessageDigest

/** Small pictures of what was opened or chosen, for the lists. They are kept in files that only this app can read. */
class Posters(private val app: App) {
	private val folder = File(app.filesDir, "pictures").apply { mkdirs() }
	private val known = object : LruCache<String, Bitmap>((Runtime.getRuntime().maxMemory() / 16 / 1024).toInt()) {
		override fun sizeOf(key: String, b: Bitmap) = b.byteCount / 1024 + 1
	}

	private fun file(name: String) = File(folder, "$name.jpg")

	/** Shows a picture, now or as soon as it has been read. Returns false if there is none. */
	fun show(view: ImageView, name: String): Boolean {
		val file = file(name); val key = "$name ${file.lastModified()}"
		if(view.tag == key) return true
		view.tag = null
		view.setImageBitmap(null)
		if(!file.exists()) return false
		view.tag = key
		known[key]?.let {
			view.setImageBitmap(it)
			return true
		}
		app.work.execute {
			val picture = try { decode(file.readBytes(), WIDTH, HEIGHT) } catch(e: IOException) { null } ?: return@execute
			app.main.post {
				known.put(key, picture)
				if(view.tag == key) view.setImageBitmap(picture)
			}
		}
		return true
	}
	/** One that this app has not made is shown elsewhere too. [view] is free for another picture. */
	fun clear(view: ImageView) {
		view.tag = null
		view.setImageBitmap(null)
	}

	fun has(name: String) = file(name).exists()
	/** Another number for every new picture, 0 if there is none. */
	fun age(name: String): Long = file(name).lastModified()
	/** Not for the main thread. */
	fun keep(name: String, picture: Bitmap) = try {
		val new = File(folder, "$name.new"); val scale = maxOf(WIDTH.toFloat() / picture.width, HEIGHT.toFloat() / picture.height)
		val small = if(scale < 1) picture.scale(maxOf(1, (picture.width * scale).toInt()), maxOf(1, (picture.height * scale).toInt())) else picture
		FileOutputStream(new).use { small.compress(Bitmap.CompressFormat.JPEG, 82, it) }
		new.renameTo(file(name))
	} catch(e: IOException) { false } // it is only a picture
	fun remove(name: String) { file(name).delete() }

	/** Those of anything else are not needed any more. */
	fun only(names: Set<String>) { folder.listFiles()?.forEach { if(it.name.removeSuffix(".jpg") !in names) it.delete() } }

	private val tried = HashSet<String>()
	/** Makes a picture of a film or a photo on this phone, and says when it is there. If that fails once, it always would. For the main thread. */
	fun make(name: String, place: String, type: String, done: () -> Unit) {
		if((type.startsWith("video/") || type.startsWith("image/")) && tried.add(place)) app.work.execute { if(take(name, place, type)) app.main.post(done) }
	}
	private fun take(name: String, place: String, type: String): Boolean {
		val picture = try {
			if(Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) app.contentResolver.loadThumbnail(place.toUri(), Size(WIDTH, HEIGHT), null) else null
		} catch(e: Exception) { null } ?: try { if(type.startsWith("video/")) frame(place) else null } catch(e: Exception) { null } ?: return false // other apps fail in many ways
		return keep(name, picture)
	}
	private fun frame(place: String): Bitmap? {
		val m = MediaMetadataRetriever()
		try {
			m.setDataSource(app, place.toUri())
			val picture = m.getFrameAtTime(1000000) ?: return null
			val scale = maxOf(WIDTH.toFloat() / picture.width, HEIGHT.toFloat() / picture.height)
			return if(scale >= 1) picture else ThumbnailUtils.extractThumbnail(picture.scale((picture.width * scale).toInt(), (picture.height * scale).toInt()), WIDTH, HEIGHT)
		} finally { m.release() }
	}

	companion object {
		const val WIDTH = 480
		const val HEIGHT = 270
		fun name(text: String): String = MessageDigest.getInstance("SHA-256").digest(text.toByteArray()).take(16).joinToString("") { "%02x".format(it) }
		fun name(link: AnyLink): String = name(link.id)
	}
}

/** A picture that has about this size on the screen. Its real size is whatever the uploader made it. */
fun decode(data: ByteArray, wide: Int, tall: Int): Bitmap? {
	val options = BitmapFactory.Options().apply { inJustDecodeBounds = true }
	BitmapFactory.decodeByteArray(data, 0, data.size, options)
	options.inJustDecodeBounds = false
	options.inSampleSize = 1
	while(options.outWidth / options.inSampleSize > 2 * wide || options.outHeight / options.inSampleSize > 2 * tall) options.inSampleSize *= 2
	return BitmapFactory.decodeByteArray(data, 0, data.size, options)
}
