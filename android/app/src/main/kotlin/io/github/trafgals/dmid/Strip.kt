package io.github.trafgals.dmid

import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Color
import android.text.format.DateUtils
import android.util.LruCache
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.widget.FrameLayout
import android.widget.ImageView
import android.widget.TextView
import androidx.recyclerview.widget.LinearLayoutManager
import androidx.recyclerview.widget.RecyclerView
import io.github.trafgals.dmid.core.Pictures
import io.github.trafgals.dmid.core.Pool
import io.github.trafgals.dmid.core.Reader
import io.github.trafgals.dmid.core.Stills
import java.io.IOException
import java.util.concurrent.CancellationException
import java.util.concurrent.Executors
import java.util.concurrent.RejectedExecutionException

/** The strip of still pictures. Only those in sight are loaded. [jump] goes to a time in milliseconds. */
class Strip(private val view: RecyclerView, private val stills: Stills, pool: Pool, private val jump: (Long) -> Unit) :
	RecyclerView.Adapter<Strip.Holder>() {
	private val reader = Reader(stills.link, pool, 4L shl 20)
	private val threads = Executors.newFixedThreadPool(4)
	private val known = LruCache<Int, Bitmap>(60)
	private val pictures = Pictures<Holder, Bitmap>(threads, { view.post(it) }, ::load) { n, b, h ->
		known.put(n, b)
		h?.picture?.setImageBitmap(b)
	}
	private val density = view.resources.displayMetrics.density
	private val tall = (54 * density).toInt()
	private val wide = (tall * stills.width.toFloat() / stills.height).toInt().coerceIn(tall / 4, tall * 4)
	private var marked = -1

	class Holder(val frame: FrameLayout, val picture: ImageView, val time: TextView) : RecyclerView.ViewHolder(frame)

	init {
		view.layoutManager = LinearLayoutManager(view.context, RecyclerView.HORIZONTAL, false)
		view.itemAnimator = null
		view.adapter = this
	}

	override fun getItemCount() = stills.count

	override fun onCreateViewHolder(parent: ViewGroup, type: Int): Holder {
		val picture = ImageView(parent.context).apply { scaleType = ImageView.ScaleType.CENTER_CROP }
		val time = TextView(parent.context).apply {
			setTextColor(Color.WHITE)
			setBackgroundColor(parent.context.getColor(R.color.shade))
			textSize = 11f
			setPadding((4 * density).toInt(), 0, (4 * density).toInt(), 0)
			importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO // the frame says it
		}
		val frame = FrameLayout(parent.context).apply {
			layoutParams = RecyclerView.LayoutParams(wide, tall).apply { marginEnd = (4 * density).toInt() }
			setBackgroundColor(Color.DKGRAY)
			isFocusable = true
			foreground = parent.context.getDrawable(R.drawable.still)
			addView(picture)
			addView(time, FrameLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT, Gravity.BOTTOM or Gravity.END))
		}
		return Holder(frame, picture, time).also { h ->
			frame.setOnClickListener { if(h.bindingAdapterPosition >= 0) jump(h.bindingAdapterPosition * stills.every * 1000L) }
		}
	}

	override fun onBindViewHolder(h: Holder, n: Int) {
		h.time.text = DateUtils.formatElapsedTime(n.toLong() * stills.every)
		h.frame.contentDescription = h.frame.context.getString(R.string.go_to, h.time.text)
		h.frame.isSelected = n == marked
		val b = known[n]
		h.picture.setImageBitmap(b)
		if(b != null) pictures.forget(h)
		else try { pictures.want(h, n) } catch(e: RejectedExecutionException) { /* closed */ }
	}

	override fun onViewRecycled(h: Holder) = pictures.forget(h)

	private fun load(n: Int): Bitmap? {
		val range = stills.range(n)
		// After anything that is needed for playing. A picture that does not come is no reason for a message.
		val data = try { reader.read(range.first.toLong(), range.last + 1L, 2) { !threads.isShutdown } } catch(e: IOException) { return null } catch(e: CancellationException) { return null }
		return decode(data, wide, tall)
	}

	/** Shows where the video is, in milliseconds. */
	fun mark(position: Long) {
		val n = (position / 1000 / stills.every).toInt().coerceIn(0, stills.count - 1)
		if(n == marked) return
		val before = marked
		marked = n
		if(before >= 0) notifyItemChanged(before)
		notifyItemChanged(n)
		// Not while the viewer is looking for something in it.
		if(view.scrollState == RecyclerView.SCROLL_STATE_IDLE)
			(view.layoutManager as LinearLayoutManager).scrollToPositionWithOffset(n, (view.width - wide) / 2)
	}

	/** Not for the main thread. */
	fun close() {
		threads.shutdownNow()
		reader.close()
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
