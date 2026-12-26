package io.github.trafgals.dmid

import android.annotation.SuppressLint
import android.app.Activity
import android.content.Context
import android.content.res.Configuration
import android.graphics.Bitmap
import android.graphics.BitmapShader
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.ColorFilter
import android.graphics.ColorMatrix
import android.graphics.ColorMatrixColorFilter
import android.graphics.LinearGradient
import android.graphics.Outline
import android.graphics.Paint
import android.graphics.PixelFormat
import android.graphics.PorterDuff
import android.graphics.PorterDuffXfermode
import android.graphics.Rect
import android.graphics.RectF
import android.graphics.RenderEffect
import android.graphics.RenderNode
import android.graphics.Shader
import android.graphics.drawable.Drawable
import android.os.Build
import android.os.SystemClock
import android.util.AttributeSet
import android.view.View
import android.view.ViewGroup
import android.view.ViewOutlineProvider
import android.view.WindowManager
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.ScrollView
import androidx.core.content.withStyledAttributes
import androidx.core.graphics.Insets
import androidx.core.graphics.scale
import androidx.core.graphics.withTranslation
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.children
import io.github.trafgals.dmid.core.Backdrop
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import kotlin.math.max
import kotlin.math.min
import kotlin.random.Random

// Panes of glass over the colours of the footage, like those of the web page: see lib/dmid/page/style.css.

fun Context.dp(n: Number): Int = (n.toFloat() * resources.displayMetrics.density + .5f).toInt()
val Context.dark: Boolean get() = resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK == Configuration.UI_MODE_NIGHT_YES

/** What shines through the glass. It keeps its colours from one screen to the next, and fades to others. */
class BackdropView(context: Context, attrs: AttributeSet? = null) : View(context, attrs) {
	private var shown = (context.applicationContext as App).backdrop
	private var before: Bitmap? = null
	private var now: Bitmap? = null
	private var since = 0L
	private val paint = Paint(Paint.FILTER_BITMAP_FLAG)
	private val grain = Paint().apply { shader = BitmapShader(GRAIN, Shader.TileMode.REPEAT, Shader.TileMode.REPEAT) }
	private val whole = Rect()

	/** Fades to other colours. */
	fun show(backdrop: Backdrop) {
		(context.applicationContext as App).backdrop = backdrop
		if(backdrop === shown && now != null) return
		shown = backdrop
		draw()
	}
	/** Takes the colours of a picture. */
	fun show(picture: Bitmap) = show(colours(picture))

	override fun onSizeChanged(w: Int, h: Int, oldw: Int, oldh: Int) = draw()

	private fun draw() {
		if(width == 0 || height == 0) return
		val wide = max(16, width / SCALE); val tall = max(16, height / SCALE); val backdrop = shown
		val tones = if(context.dark) Backdrop.Tones.DARK else Backdrop.Tones.LIGHT
		val first = now == null
		val work = { Bitmap.createBitmap(backdrop.paint(tones, wide, tall), wide, tall, Bitmap.Config.ARGB_8888) }
		if(first) return turn(work(), false) // else the screen would flash
		PAINTER.execute {
			if(backdrop !== shown) return@execute
			val picture = work()
			post { if(backdrop === shown) turn(picture, true) }
		}
	}
	private fun turn(picture: Bitmap, fade: Boolean) {
		// What is not finished fading yet is close enough to its end.
		before = if(fade) now else null
		now = picture
		since = SystemClock.uptimeMillis()
		invalidate()
	}

	override fun onDraw(canvas: Canvas) {
		whole.set(0, 0, width, height)
		val share = ((SystemClock.uptimeMillis() - since) / FADE).coerceAtMost(1f)
		paint.alpha = 255
		before?.let { canvas.drawBitmap(it, null, whole, paint) }
		if(before != null) paint.alpha = (share * 255).toInt()
		now?.let { canvas.drawBitmap(it, null, whole, paint) }
		canvas.drawPaint(grain)
		if(before != null) if(share < 1f) postInvalidateOnAnimation() else before = null
	}

	companion object {
		private const val SCALE = 8
		private const val FADE = 1200f
		private val PAINTER: ExecutorService = Executors.newSingleThreadExecutor { Thread(it, "backdrop").apply { isDaemon = true } }
		/** A little grain, without which soft colours show steps on most screens. */
		private val GRAIN: Bitmap by lazy {
			val random = Random(1)
			Bitmap.createBitmap(IntArray(160 * 160) { random.nextInt(6) shl 24 or if(random.nextBoolean()) 0xffffff else 0 }, 160, 160, Bitmap.Config.ARGB_8888)
		}

		fun colours(picture: Bitmap): Backdrop {
			val small = if(picture.width == 64 && picture.height == 36) picture else picture.scale(64, 36)
			return Backdrop.of(IntArray(64 * 36).also { small.getPixels(it, 0, 64, 0, 0, 64, 36) }, 64, 36)
		}
	}
}

/** What scrolls by behind the bars of glass, see [Frost]. */
class Stage(context: Context, attrs: AttributeSet?) : FrameLayout(context, attrs) {
	/** All that is on it, recorded for [Frost], which draws it once more. When something changes, the phone draws both again by itself. */
	val picture: RenderNode? = if(Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) RenderNode("stage") else null

	private val above = Paint().apply { xfermode = PorterDuffXfermode(PorterDuff.Mode.DST_IN) }
	private val below = Paint(above)
	private var top = 0
	private var bottom = 0

	/** What scrolls fades out towards the edges of the screen, over so many pixels: it must not get mixed up with the clock there. */
	fun fade(top: Int, bottom: Int) {
		this.top = top
		this.bottom = bottom
		above.shader = LinearGradient(0f, 0f, 0f, top.toFloat().coerceAtLeast(1f), FADED, FADES, Shader.TileMode.CLAMP)
		below.shader = LinearGradient(0f, bottom.toFloat().coerceAtLeast(1f), 0f, 0f, FADED, FADES, Shader.TileMode.CLAMP)
		invalidate()
	}
	override fun drawChild(canvas: Canvas, child: View, time: Long): Boolean {
		if(child is BackdropView || top + bottom == 0) return super.drawChild(canvas, child, time)
		var more = false
		fun part(from: Int, to: Int, veil: Paint?) = canvas.withTranslation(0f, from.toFloat()) {
			val wide = width.toFloat(); val tall = (to - from).toFloat()
			if(tall <= 0) return@withTranslation
			val layer = if(veil == null) save().also { clipRect(0f, 0f, wide, tall) } else saveLayer(0f, 0f, wide, tall, null)
			withTranslation(0f, -from.toFloat()) { more = super.drawChild(this, child, time) || more }
			if(veil != null) drawRect(0f, 0f, wide, tall, veil)
			restoreToCount(layer)
		}
		part(0, top, above)
		part(top, height - bottom, null)
		part(height - bottom, height, below)
		return more
	}

	override fun dispatchDraw(canvas: Canvas) {
		if(Build.VERSION.SDK_INT < Build.VERSION_CODES.S || picture == null || !canvas.isHardwareAccelerated) return super.dispatchDraw(canvas)
		picture.setPosition(0, 0, width, height)
		val record = picture.beginRecording()
		try { super.dispatchDraw(record) } finally { picture.endRecording() }
		canvas.drawRenderNode(picture)
	}

	private companion object {
		val FADED = intArrayOf(0, 0x90000000.toInt(), 0xff000000.toInt())
		val FADES = floatArrayOf(0f, .45f, 1f)
	}
}

/**
 * A bar of frosted glass over a [Stage] next to it: what is behind it is blurred, where the phone can do that (from
 * Android 12 on). Elsewhere it is hardly transparent.
 */
class Frost(context: Context, attrs: AttributeSet?) : FrameLayout(context, attrs) {
	private val radius: Float
	private val glass: Glass
	private val blurs = Build.VERSION.SDK_INT >= Build.VERSION_CODES.S
	private val room = context.dp(BLUR * 2)
	private val behind: RenderNode? = if(Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) RenderNode("frost").apply {
		val far = BLUR * resources.displayMetrics.density
		setRenderEffect(RenderEffect.createColorFilterEffect(ColorMatrixColorFilter(ColorMatrix().apply { setSaturation(1.7f) }),
			RenderEffect.createBlurEffect(far, far, Shader.TileMode.CLAMP)))
	} else null

	init {
		var corners = 0f
		context.withStyledAttributes(attrs, R.styleable.Frost) { corners = getDimension(R.styleable.Frost_radius, 0f) }
		radius = corners
		glass = Glass(context, radius, context.getColor(if(blurs) R.color.over else R.color.over_sharp))
		setWillNotDraw(false)
		clipToOutline = true
		outlineProvider = object : ViewOutlineProvider() {
			override fun getOutline(view: View, outline: Outline) = outline.setRoundRect(0, 0, view.width, view.height, minOf(radius, view.height / 2f))
		}
		isClickable = true // what is behind it must not be pressed through it
	}

	override fun onDraw(canvas: Canvas) {
		val stage = (parent as? ViewGroup)?.children?.firstOrNull { it is Stage } as Stage?; val picture = stage?.picture
		if(Build.VERSION.SDK_INT >= Build.VERSION_CODES.S && picture != null && behind != null && canvas.isHardwareAccelerated && picture.hasDisplayList()) {
			// Larger than the bar, so that what comes near it already shines into it.
			behind.setPosition(-room, -room, width + room, height + room)
			val record = behind.beginRecording()
			try {
				record.translate((room + stage.left - left).toFloat(), (room + stage.top - top).toFloat())
				record.drawRenderNode(picture)
			} finally { behind.endRecording() }
			canvas.drawRenderNode(behind)
		}
		glass.setBounds(0, 0, width, height)
		glass.draw(canvas)
	}

	private companion object { const val BLUR = 20 }
}

/** A pane of glass: light falls on it from the top left. */
class Glass(context: Context, private val radius: Float, fill: Int = context.getColor(R.color.pane)) : Drawable() {
	private val thin = max(1f, context.resources.displayMetrics.density)
	private val fill = Paint(Paint.ANTI_ALIAS_FLAG).apply { color = fill }
	private val sheen = Paint(Paint.ANTI_ALIAS_FLAG)
	private val edge = Paint(Paint.ANTI_ALIAS_FLAG).apply { style = Paint.Style.STROKE; strokeWidth = thin; color = context.getColor(R.color.edge) }
	private val rim = Paint(Paint.ANTI_ALIAS_FLAG).apply { style = Paint.Style.STROKE; strokeWidth = thin }
	private val sheens = intArrayOf(context.getColor(R.color.sheen_first), 0xffffff, context.getColor(R.color.sheen_last))
	private val rims = intArrayOf(context.getColor(R.color.rim_first), context.getColor(R.color.rim_second), context.getColor(R.color.rim_third), context.getColor(R.color.rim_last))
	private val area = RectF()
	private val line = RectF()

	override fun onBoundsChange(b: Rect) {
		area.set(b)
		line.set(b)
		line.inset(thin / 2, thin / 2)
		// Like linear-gradient(155deg, …) on the web page
		val x = .4226f; val y = .9063f; val half = (b.width() * x + b.height() * y) / 2
		fun light(colours: IntArray, at: FloatArray) = LinearGradient(b.exactCenterX() - x * half, b.exactCenterY() - y * half, b.exactCenterX() + x * half, b.exactCenterY() + y * half, colours, at, Shader.TileMode.CLAMP)
		sheen.shader = light(sheens, floatArrayOf(0f, .45f, 1f))
		rim.shader = light(rims, floatArrayOf(0f, .38f, .66f, 1f))
	}
	override fun draw(canvas: Canvas) {
		val r = minOf(radius, area.height() / 2)
		canvas.drawRoundRect(area, r, r, fill)
		canvas.drawRoundRect(area, r, r, sheen)
		canvas.drawRoundRect(line, r - thin / 2, r - thin / 2, edge)
		canvas.drawRoundRect(line, r - thin / 2, r - thin / 2, rim)
	}
	override fun getOutline(outline: Outline) = outline.run {
		setRoundRect(bounds, minOf(radius, bounds.height() / 2f))
		alpha = 0f
	}
	override fun setAlpha(alpha: Int) {}
	override fun setColorFilter(filter: ColorFilter?) {}
	@Deprecated("Deprecated in Java")
	override fun getOpacity() = PixelFormat.TRANSLUCENT
}

/** Things on a pane of glass. */
class Pane(context: Context, attrs: AttributeSet?) : LinearLayout(context, attrs) {
	init { background = Glass(context, context.dp(26).toFloat()) }
}

/** A picture in the shape of a film, or of an album, with round corners. */
class Frame(context: Context, attrs: AttributeSet?) : FrameLayout(context, attrs) {
	var square = false
		set(on) {
			if(field == on) return
			field = on
			requestLayout()
		}
	init {
		clipToOutline = true
		outlineProvider = object : ViewOutlineProvider() {
			override fun getOutline(view: View, outline: Outline) = outline.setRoundRect(0, 0, view.width, view.height, context.dp(14).toFloat())
		}
	}
	override fun onMeasure(width: Int, height: Int) = super.onMeasure(width, MeasureSpec.makeMeasureSpec(MeasureSpec.getSize(width).let { if(square) it else it * 9 / 16 }, MeasureSpec.EXACTLY))
}

/**
 * A page that scrolls below the bars and above the keyboard: its padding is the room they take up. Android's own takes what
 * lies behind them for visible, so the keyboard would cover the very field it came for.
 */
class Scroll(context: Context, attrs: AttributeSet?) : ScrollView(context, attrs) {
	private var below = 0
	private val field = Rect()

	override fun computeScrollDeltaToGetChildRectOnScreen(rect: Rect): Int {
		val room = height - paddingTop - paddingBottom; val end = max(0, (getChildAt(0)?.height ?: 0) - room)
		val above = rect.top - scrollY - paddingTop; val under = above + rect.height() - room
		// No further than it can go: before anything has its place, that would be an animation from the top to the top,
		// which undoes the way to the field that has the focus.
		return when {
			above > 0 && under > 0 -> min(above, under)
			above < 0 && under < 0 -> max(above, under)
			else -> 0
		}.coerceIn(-scrollY, max(0, end - scrollY))
	}

	override fun onLayout(changed: Boolean, l: Int, t: Int, r: Int, b: Int) {
		super.onLayout(changed, l, t, r, b)
		// The keyboard only comes when a field already has the focus.
		if(paddingBottom > below) findFocus()?.takeIf { it !== this }?.run {
			getDrawingRect(field)
			requestRectangleOnScreen(field)
		}
		below = paddingBottom
	}
}

/** Draws behind the bars of the system too. [make] is told how much room those take up, and the keyboard, whenever that changes. */
@SuppressLint("InlinedApi")
fun Activity.edgeToEdge(make: (room: Insets, keyboard: Boolean) -> Unit) {
	WindowCompat.setDecorFitsSystemWindows(window, false)
	if(Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) window.attributes = window.attributes.apply {
		layoutInDisplayCutoutMode = if(Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_ALWAYS else WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES
	}
	if(Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) window.isNavigationBarContrastEnforced = false
	val content = findViewById<View>(android.R.id.content)
	WindowCompat.getInsetsController(window, content).run {
		isAppearanceLightStatusBars = !dark
		isAppearanceLightNavigationBars = !dark
	}
	ViewCompat.setOnApplyWindowInsetsListener(content) { _, all ->
		val keyboard = all.isVisible(WindowInsetsCompat.Type.ime())
		make(all.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout() or WindowInsetsCompat.Type.ime()), keyboard)
		WindowInsetsCompat.CONSUMED
	}
}

val Int.clear: Int get() = Color.argb(0, Color.red(this), Color.green(this), Color.blue(this))
