package io.github.trafgals.dmid

import android.annotation.SuppressLint
import android.content.Context
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.util.AttributeSet
import androidx.annotation.OptIn
import androidx.core.content.withStyledAttributes
import androidx.media3.common.util.UnstableApi
import androidx.media3.ui.DefaultTimeBar
import androidx.media3.ui.TimeBar
import kotlin.math.max
import androidx.media3.ui.R as Ui

/** Shows how far the film is, and goes elsewhere. Its colours are those for a film, unless it says others. Media3 draws the knob on it, and the line would have no round ends there. */
@OptIn(UnstableApi::class)
class Track(context: Context, attrs: AttributeSet?) : DefaultTimeBar(context, attrs), TimeBar.OnScrubListener {
	private val paint = Paint(Paint.ANTI_ALIAS_FLAG)
	private val thick = context.dp(5).toFloat()
	private var edge = 0f
	private var long = 0L
	private var at = 0L
	private var loaded = 0L
	private var moving = false
	private var line = 0
	private var rest = 0

	init {
		context.withStyledAttributes(attrs, R.styleable.Track) {
			line = getColor(R.styleable.Track_line, context.getColor(R.color.film_line))
			rest = getColor(R.styleable.Track_rest, Color.WHITE)
		}
		context.withStyledAttributes(attrs, Ui.styleable.DefaultTimeBar) { edge = getDimension(Ui.styleable.DefaultTimeBar_scrubber_dragged_size, 0f) / 2 }
		addListener(this)
	}

	override fun setDuration(duration: Long) {
		long = duration
		super.setDuration(duration)
	}
	override fun setBufferedPosition(position: Long) {
		loaded = position
		super.setBufferedPosition(position)
	}
	override fun setPosition(position: Long) {
		if(!moving) at = position
		super.setPosition(position)
	}
	override fun onScrubStart(bar: TimeBar, position: Long) {
		moving = true
		at = position
	}
	override fun onScrubMove(bar: TimeBar, position: Long) { at = position }
	override fun onScrubStop(bar: TimeBar, position: Long, canceled: Boolean) { moving = false }

	override fun onDraw(canvas: Canvas) {
		val left = paddingLeft + edge; val long = width - paddingRight - edge - left; val top = (height - thick) / 2
		fun line(share: Float, colour: Int) {
			paint.color = colour
			if(share > 0) canvas.drawRoundRect(left, top, left + max(thick, long * share.coerceAtMost(1f)), top + thick, thick / 2, thick / 2, paint)
		}
		line(1f, rest.faint(64))
		if(this.long > 0) {
			line(loaded.toFloat() / this.long, rest.faint(80))
			line(at.toFloat() / this.long, line)
		}
		super.onDraw(canvas)
	}

	private fun Int.faint(alpha: Int) = Color.argb(alpha, Color.red(this), Color.green(this), Color.blue(this))
}
