package io.github.trafgals.dmid

import android.graphics.Bitmap
import android.graphics.Outline
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.view.ViewGroup.LayoutParams.MATCH_PARENT
import android.view.ViewGroup.LayoutParams.WRAP_CONTENT
import android.view.ViewOutlineProvider
import android.widget.FrameLayout
import android.widget.ImageView
import android.widget.TextView
import androidx.recyclerview.widget.LinearLayoutManager
import androidx.recyclerview.widget.RecyclerView
import io.github.trafgals.dmid.core.Networks
import io.github.trafgals.dmid.core.Pictures
import io.github.trafgals.dmid.core.Pool
import io.github.trafgals.dmid.core.Reader
import io.github.trafgals.dmid.core.Stills
import java.io.IOException
import java.util.concurrent.CancellationException
import java.util.concurrent.Executors

/** The strip of still pictures. Only those in sight are loaded, and none before [load]. [jump] goes to a time in milliseconds. */
class Strip(private val view: RecyclerView, private val stills: Stills, pool: Pool, networks: Networks, private val jump: (Long) -> Unit) :
	RecyclerView.Adapter<Strip.Holder>() {
	private val reader = Reader(stills.link, pool, 4L shl 20)
	private val threads = Executors.newFixedThreadPool(4)
	private val pictures = Pictures<Holder, Int, Bitmap>(threads, { view.post(it) }, networks, 60, { 1 }, ::fetch) { h, b -> h.picture.setImageBitmap(b) }
	private var loading = false
	private val tall = view.context.dp(62)
	private val wide = (tall * stills.width.toFloat() / stills.height).toInt().coerceIn(tall / 4, tall * 4)
	private var marked = -1
	/** Whether it lies over the film, or below it on the page. */
	var film = false
		set(on) {
			if(field == on) return
			field = on
			view.recycledViewPool.clear()
			view.adapter = this // makes them anew
		}

	class Holder(val frame: FrameLayout, val picture: ImageView, val time: TextView) : RecyclerView.ViewHolder(frame)

	init {
		view.layoutManager = LinearLayoutManager(view.context, RecyclerView.HORIZONTAL, false)
		view.itemAnimator = null
		view.adapter = this
	}

	override fun getItemCount() = stills.count

	override fun onCreateViewHolder(parent: ViewGroup, type: Int): Holder {
		val context = parent.context
		val picture = ImageView(context).apply { scaleType = ImageView.ScaleType.CENTER_CROP }
		val time = TextView(context, null, 0, R.style.Badge).apply {
			textSize = 11f
			importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO // the frame says it
		}
		val frame = FrameLayout(context).apply {
			layoutParams = RecyclerView.LayoutParams(wide, tall).apply { marginEnd = context.dp(6) }
			setBackgroundResource(R.drawable.cover)
			isFocusable = true
			foreground = context.getDrawable(if(film) R.drawable.still_film else R.drawable.still)
			clipToOutline = true
			outlineProvider = object : ViewOutlineProvider() {
				override fun getOutline(view: View, outline: Outline) = outline.setRoundRect(0, 0, view.width, view.height, context.dp(12).toFloat())
			}
			addView(picture)
			addView(time, FrameLayout.LayoutParams(WRAP_CONTENT, WRAP_CONTENT, Gravity.BOTTOM or Gravity.END).apply { setMargins(0, 0, context.dp(5), context.dp(5)) })
		}
		return Holder(frame, picture, time).also { h ->
			frame.setOnClickListener { if(h.bindingAdapterPosition >= 0) jump(h.bindingAdapterPosition * stills.every * 1000L) }
		}
	}

	override fun onBindViewHolder(h: Holder, n: Int) {
		h.time.text = clock(n.toLong() * stills.every)
		h.frame.contentDescription = h.frame.context.getString(R.string.go_to, h.time.text)
		h.frame.isSelected = n == marked
		h.picture.setImageBitmap(if(loading) pictures.want(h, n) else null)
	}

	override fun onViewRecycled(h: Holder) = pictures.forget(h)

	/** From now on there are pictures. Until then there are only frames, so that what is below does not move later. */
	fun load() {
		if(loading) return
		loading = true
		notifyItemRangeChanged(0, stills.count)
	}
	/** Has to be called when there may be another network. */
	fun check() = pictures.check()

	private fun fetch(n: Int): Bitmap? {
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
		center()
	}
	/** Not while the viewer is looking for something in it. */
	fun center() {
		if(marked >= 0 && view.scrollState == RecyclerView.SCROLL_STATE_IDLE)
			(view.layoutManager as LinearLayoutManager).scrollToPositionWithOffset(marked, (view.width - wide) / 2 - view.paddingLeft)
	}

	/** Not for the main thread. */
	fun close() {
		threads.shutdownNow()
		reader.close()
	}

	companion object {
		/** The list for it, which can move from one place to another. */
		fun make(place: FrameLayout) = RecyclerView(place.context).also {
			it.clipToPadding = false
			it.setPadding(place.context.dp(12), place.context.dp(10), place.context.dp(6), 0)
			it.visibility = View.GONE
			it.id = R.id.strip
			place.addView(it, FrameLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT))
		}
	}
}
