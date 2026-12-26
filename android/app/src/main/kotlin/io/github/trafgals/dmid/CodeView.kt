package io.github.trafgals.dmid

import android.content.Context
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.util.AttributeSet
import android.view.View
import io.github.trafgals.dmid.core.Codes
import kotlin.math.min

/** A QR code. Dark on white, by day and by night, because not everything that has a camera can read it the other way round. */
class CodeView(context: Context, attrs: AttributeSet?) : View(context, attrs) {
	var text = ""
		set(now) {
			field = now
			dots = Codes.make(now)
			invalidate()
		}
	private var dots = listOf<BooleanArray>()
	private val paint = Paint(Paint.ANTI_ALIAS_FLAG)

	override fun onMeasure(width: Int, height: Int) {
		val side = min(MeasureSpec.getSize(width), context.dp(300))
		setMeasuredDimension(side, side)
	}

	override fun onDraw(canvas: Canvas) {
		if(dots.isEmpty()) return
		paint.color = Color.WHITE
		val round = context.dp(14).toFloat()
		canvas.drawRoundRect(0f, 0f, width.toFloat(), height.toFloat(), round, round, paint)
		paint.color = Color.BLACK
		// Whole pixels, or there would be fine lines between the dots.
		val dot = width / (dots.size + 2 * Codes.BORDER); val first = (width - dot * dots.size) / 2
		for((y, line) in dots.withIndex()) for((x, dark) in line.withIndex()) if(dark) {
			val left = (first + x * dot).toFloat(); val top = (first + y * dot).toFloat()
			canvas.drawRect(left, top, left + dot, top + dot, paint)
		}
	}
}
