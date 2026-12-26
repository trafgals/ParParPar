@file:SuppressLint("ExifInterface") // what was wrong with it is mended since Android 7

package io.github.trafgals.dmid

import android.annotation.SuppressLint
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Matrix
import android.media.ExifInterface
import android.media.MediaMetadataRetriever
import android.media.ThumbnailUtils
import android.os.Build
import android.util.LruCache
import android.util.Size
import android.widget.ImageView
import androidx.core.graphics.scale
import androidx.core.net.toUri
import io.github.trafgals.dmid.core.AnyLink
import io.github.trafgals.dmid.core.Entry
import io.github.trafgals.dmid.core.Library
import io.github.trafgals.dmid.core.Link
import io.github.trafgals.dmid.core.Pool
import io.github.trafgals.dmid.core.Reader
import io.github.trafgals.dmid.core.VersionList
import io.github.trafgals.dmid.core.replace
import java.io.File
import java.io.IOException
import java.io.InputStream
import java.security.MessageDigest
import java.util.concurrent.CancellationException
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean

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
	/** Another number for every new picture. If there is none, one less than 1 for every new chance to get it. */
	fun age(name: String): Long = file(name).lastModified().takeIf { it > 0 } ?: -chances
	/** Not for the main thread. */
	fun keep(name: String, picture: Bitmap) = try {
		val scale = maxOf(WIDTH.toFloat() / picture.width, HEIGHT.toFloat() / picture.height)
		val small = if(scale < 1) picture.scale(maxOf(1, (picture.width * scale).toInt()), maxOf(1, (picture.height * scale).toInt())) else picture
		file(name).replace { small.compress(Bitmap.CompressFormat.JPEG, 82, it) }
		true
	} catch(e: IOException) { false } // it is only a picture
	/** For the main thread. */
	fun remove(name: String) {
		tried.remove(name)
		file(name).delete()
	}

	/** Those of anything else are not needed any more. */
	fun only(names: Set<String>) { folder.listFiles()?.forEach { if(it.name.removeSuffix(".jpg") !in names) it.delete() } }

	private val tried = HashSet<String>()
	/** Makes a picture of a film or a photo on this phone, and says when it is there. If that fails once, it always would. For the main thread. */
	fun make(name: String, place: String, type: String, done: () -> Unit) {
		if((type.startsWith("video/") || type.startsWith("image/")) && tried.add(name)) app.work.execute { if(take(name, place, type)) app.main.post(done) }
	}

	private val sought = HashSet<String>()
	private var chances = 0L
	private val far = Executors.newSingleThreadExecutor { Thread(it, "pictures").apply { isDaemon = true } }
	/** Gets a picture of what was watched on another device, and says when it is there: its cover, or else one of its still pictures. For the main thread. */
	fun fetch(e: Entry, done: () -> Unit) {
		val link = e.link ?: return; val name = name(link)
		if(app.store.server == null || !sought.add(name)) return
		far.execute {
			val left = AtomicBoolean()
			// What does not come is no reason for a message.
			val picture = try { app.line.take()?.use { portrait(e, link, it.pool) { app.visible.also { if(!it) left.set(true) } } } } catch(e: IOException) { null } catch(e: CancellationException) { null }
			if(picture != null && keep(name, picture)) app.main.post(done)
			// The app went out of sight before that. It can try again when it is back.
			else if(left.get()) app.main.post {
				sought.remove(name)
				chances++
				app.changed()
			}
		}
	}
	private fun portrait(e: Entry, link: AnyLink, pool: Pool, wanted: () -> Boolean): Bitmap? {
		e.cover?.let { return decode(Library.readAll(it, pool, 2, wanted), WIDTH, HEIGHT) }
		val stills = (link as? Link)?.let { VersionList.fetch(it, pool, wanted) }?.stills ?: return null; val range = stills.range((stills.count - 1) / 5)
		return Reader(stills.link, pool, 4L shl 20).use { decode(it.read(range.first.toLong(), range.last + 1L, 2, wanted), WIDTH, HEIGHT) }
	}
	/** There is another network or another server, so what could not be had may be there now. */
	fun retry() {
		sought.clear()
		chances++
	}

	private fun take(name: String, place: String, type: String): Boolean {
		val picture = try {
			if(Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) app.contentResolver.loadThumbnail(place.toUri(), Size(WIDTH, HEIGHT), null) else null
		} catch(e: Exception) { null } ?: try { if(type.startsWith("video/")) frame(place) else photo(place) } catch(e: Exception) { null } ?: return false // other apps fail in many ways
		return keep(name, picture)
	}
	private fun photo(place: String): Bitmap? {
		fun <T> read(work: (InputStream) -> T): T? = app.contentResolver.openInputStream(place.toUri())?.use(work)
		val options = BitmapFactory.Options().apply { inJustDecodeBounds = true }
		read { BitmapFactory.decodeStream(it, null, options) }
		val picture = read { BitmapFactory.decodeStream(it, null, options.sample(WIDTH, HEIGHT)) } ?: return null
		// If that cannot be read, the picture still can.
		val turned = when(try { read { ExifInterface(it).getAttributeInt(ExifInterface.TAG_ORIENTATION, 0) } } catch(e: Exception) { null }) {
			ExifInterface.ORIENTATION_ROTATE_90 -> 90f
			ExifInterface.ORIENTATION_ROTATE_180 -> 180f
			ExifInterface.ORIENTATION_ROTATE_270 -> 270f
			else -> return picture
		}
		return Bitmap.createBitmap(picture, 0, 0, picture.width, picture.height, Matrix().apply { setRotate(turned) }, true)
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
	return BitmapFactory.decodeByteArray(data, 0, data.size, options.sample(wide, tall))
}
/** After the bounds are known: how much of the picture has to be read for that size. */
private fun BitmapFactory.Options.sample(wide: Int, tall: Int) = apply {
	inJustDecodeBounds = false
	inSampleSize = 1
	while(outWidth / inSampleSize > 2 * wide || outHeight / inSampleSize > 2 * tall) inSampleSize *= 2
}
