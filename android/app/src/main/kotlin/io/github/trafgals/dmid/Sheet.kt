package io.github.trafgals.dmid

import android.app.Activity
import android.app.Dialog
import android.content.Context
import android.content.res.ColorStateList
import android.os.Build
import android.util.AttributeSet
import android.view.Gravity
import android.view.KeyEvent
import android.view.View
import android.view.ViewGroup
import android.view.WindowManager
import android.view.inputmethod.InputMethodManager
import android.widget.Button
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.TextView
import androidx.core.view.children
import androidx.core.view.isGone
import androidx.core.view.isVisible
import kotlin.math.max
import kotlin.math.min

/** A sheet of glass that comes up from below, with a question or something to choose. */
class Sheet(private val activity: Activity, title: CharSequence, text: CharSequence?) : Dialog(activity, R.style.Sheet) {
	private val body: LinearLayout
	private val buttons: ViewGroup

	init {
		setContentView(R.layout.sheet)
		setTitle(title) // for screen readers
		findViewById<TextView>(R.id.title).text = title
		findViewById<TextView>(R.id.text).fill(text)
		body = findViewById(R.id.body)
		buttons = findViewById(R.id.buttons)
		window!!.run {
			setGravity(Gravity.BOTTOM or Gravity.CENTER_HORIZONTAL)
			attributes = attributes.apply { y = context.dp(MARGIN) }
			val blurs = Build.VERSION.SDK_INT >= Build.VERSION_CODES.S && context.getSystemService(WindowManager::class.java).isCrossWindowBlurEnabled
			if(Build.VERSION.SDK_INT >= Build.VERSION_CODES.S && blurs) setBackgroundBlurRadius(context.dp(24))
			setBackgroundDrawable(Glass(context, context.dp(28).toFloat(), context.getColor(if(blurs) R.color.over else R.color.over_sharp)))
		}
		fit()
	}
	override fun onStart() {
		super.onStart()
		(firstIn(body) ?: firstIn(buttons))?.isFocusedByDefault = true
	}
	/** Where somebody with a keyboard begins: the first thing to choose. A text can have the focus too, but only so that it can be copied. */
	private fun firstIn(group: ViewGroup): View? = group.children.filter { it.isVisible }.firstNotNullOfOrNull {
		if(it.isFocusable && !(it is TextView && it.isTextSelectable)) it else (it as? ViewGroup)?.let(::firstIn)
	}
	/** As wide as the screen is now. */
	fun fit() = window!!.setLayout(context.dp(min(activity.resources.configuration.screenWidthDp, 580) - 2 * MARGIN), ViewGroup.LayoutParams.WRAP_CONTENT)

	/** Something to choose. [checked]: whether it is what is chosen now, null if that makes no sense. */
	fun row(text: CharSequence, icon: Int = 0, note: CharSequence? = null, checked: Boolean? = null, action: () -> Unit): Sheet {
		val row = layoutInflater.inflate(R.layout.row, body, false)
		row.findViewById<TextView>(R.id.name).text = text
		row.findViewById<TextView>(R.id.note).fill(note)
		row.findViewById<ImageView>(R.id.icon).run {
			if(icon != 0) setImageResource(icon) else if(checked != null) setImageResource(R.drawable.ic_check)
			visibility = if(icon == 0 && checked == null) View.GONE else if(icon == 0 && checked == false) View.INVISIBLE else View.VISIBLE
			if(checked == true) imageTintList = ColorStateList.valueOf(context.getColor(R.color.accent))
		}
		row.isSelected = checked == true
		row.setOnClickListener {
			dismiss()
			action()
		}
		body.addView(row)
		return this
	}
	fun heading(text: CharSequence): Sheet {
		body.addView((layoutInflater.inflate(R.layout.heading, body, false) as TextView).also { it.text = text })
		return this
	}
	/** Puts [layout] into it, and lets [fill] do the rest. */
	fun with(layout: Int, fill: (View) -> Unit): Sheet {
		body.addView(layoutInflater.inflate(layout, body, false).also(fill))
		return this
	}
	/** The last one is what the sheet is for, if there are several. */
	fun button(text: CharSequence, main: Boolean = false, action: () -> Unit = {}): Sheet {
		val button = layoutInflater.inflate(if(main) R.layout.button_primary else R.layout.button_plain, buttons, false) as Button
		button.text = text
		button.setOnClickListener {
			dismiss()
			action()
		}
		buttons.addView(button)
		buttons.visibility = View.VISIBLE
		return this
	}

	private companion object { const val MARGIN = 10 }
}

/** Shows a text, or nothing at all. */
fun TextView.fill(new: CharSequence?) {
	visibility = if(new.isNullOrEmpty()) View.GONE else View.VISIBLE
	// Setting the same again would disturb screen readers.
	if(!text.contentEquals(new ?: "")) text = new
}

/** Whoever has typed everything wants to see what comes of it. */
fun View.hideKeyboard() { context.getSystemService(InputMethodManager::class.java).hideSoftInputFromWindow(windowToken, 0) }

/** What the key at the end of the keyboard does: "Go", "Search" or "Done". On a real keyboard that is Enter. */
fun TextView.onEnter(work: () -> Unit) = setOnEditorActionListener { _, _, key ->
	// Of a real key, both the press and the release arrive here.
	if(key == null || (key.action == KeyEvent.ACTION_DOWN && key.repeatCount == 0)) {
		hideKeyboard()
		work()
	}
	true
}

/** Buttons next to each other, all of them as wide. If one has too much to say for that, they are below each other, and the last one comes first. */
class Buttons(context: Context, attrs: AttributeSet?) : ViewGroup(context, attrs) {
	private val gap = context.dp(8)
	private var below = false

	override fun onMeasure(width: Int, height: Int) {
		val room = MeasureSpec.getSize(width); val share = (room - gap * (childCount - 1)) / max(1, childCount)
		measureChildren(MeasureSpec.UNSPECIFIED, MeasureSpec.UNSPECIFIED)
		below = children.any { it.measuredWidth > share }
		for(v in children) v.measure(MeasureSpec.makeMeasureSpec(if(below) room else share, MeasureSpec.EXACTLY), MeasureSpec.UNSPECIFIED)
		val heights = children.map { it.measuredHeight }
		setMeasuredDimension(room, if(below) heights.sum() + gap * (childCount - 1) else heights.maxOrNull() ?: 0)
	}
	override fun onLayout(changed: Boolean, l: Int, t: Int, r: Int, b: Int) {
		var at = 0; val start = layoutDirection == LAYOUT_DIRECTION_LTR
		for(v in if(below) children.toList().asReversed() else children.toList()) {
			val left = if(below) 0 else if(start) at else r - l - at - v.measuredWidth; val top = if(below) at else 0
			v.layout(left, top, left + v.measuredWidth, top + v.measuredHeight)
			at += gap + if(below) v.measuredHeight else v.measuredWidth
		}
	}
}

/** Puts one thing after the other, in as many lines as they need. */
class Flow(context: Context, attrs: AttributeSet?) : ViewGroup(context, attrs) {
	private val gap = context.dp(8)

	private fun place(width: Int, put: (View, Int, Int) -> Unit): Int {
		var x = 0; var y = 0; var high = 0
		for(i in 0 until childCount) {
			val v = getChildAt(i)
			if(v.isGone) continue
			if(x > 0 && x + v.measuredWidth > width) {
				x = 0
				y += high + gap
				high = 0
			}
			put(v, x, y)
			x += v.measuredWidth + gap
			high = max(high, v.measuredHeight)
		}
		return y + high
	}
	override fun onMeasure(width: Int, height: Int) {
		val room = MeasureSpec.getSize(width) - paddingLeft - paddingRight
		measureChildren(MeasureSpec.makeMeasureSpec(room, MeasureSpec.AT_MOST), MeasureSpec.UNSPECIFIED)
		setMeasuredDimension(MeasureSpec.getSize(width), place(room) { _, _, _ -> } + paddingTop + paddingBottom)
	}
	override fun onLayout(changed: Boolean, l: Int, t: Int, r: Int, b: Int) {
		val rtl = layoutDirection == LAYOUT_DIRECTION_RTL; val room = r - l - paddingLeft - paddingRight
		place(room) { v, x, y ->
			val left = paddingLeft + if(rtl) room - x - v.measuredWidth else x
			v.layout(left, paddingTop + y, left + v.measuredWidth, paddingTop + y + v.measuredHeight)
		}
	}
}
