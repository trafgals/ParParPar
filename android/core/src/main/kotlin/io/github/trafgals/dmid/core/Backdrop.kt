package io.github.trafgals.dmid.core

import kotlin.math.cbrt
import kotlin.math.floor
import kotlin.math.hypot
import kotlin.math.max
import kotlin.math.min
import kotlin.math.pow
import kotlin.math.roundToInt

/**
 * What shines through the glass: the colours of the footage on show, blurred beyond recognition. They are brought into
 * a narrow range of brightness, so that text on the glass can be read whatever the footage looks like. The numbers are
 * those of the web page, see lib/dmid/page/backdrop.js.
 */
class Backdrop private constructor(private val raw: Array<DoubleArray>) {
	/**
	 * Limits for the brightness, as lightness in the Oklab colour space, and for how colourful it may be. Everything
	 * is mixed with a little of a tint, which keeps dark yellows from looking like mud.
	 */
	enum class Tones(internal val from: Double, internal val to: Double, internal val chroma: Double, internal val boost: Double,
			internal val a: Double, internal val b: Double, internal val share: Double) {
		DARK(.19, .36, .074, 1.6, -.032, -.022, .26),
		LIGHT(.85, .95, .055, .9, -.02, .0, .25);

		/** Brings a colour within the limits. */
		internal fun limit(c: DoubleArray): DoubleArray {
			val much = hypot(c[1], c[2])
			val scale = if(much > 0) min(much * boost, chroma) / much * (1 - share) else 0.0
			return doubleArrayOf(from + (to - from) * min(1.0, c[0]), c[1] * scale + a * share, c[2] * scale + b * share)
		}
	}

	/** Its pixels, 0xAARRGGBB, row by row. A small picture is enough: there is nothing in it but soft colours. */
	fun paint(tones: Tones, width: Int, height: Int): IntArray {
		val few = raw.map(tones::limit); val across = weights(COLUMNS, width); val along = weights(ROWS, height)
		return IntArray(width * height) { i ->
			var l = 0.0; var a = 0.0; var b = 0.0
			for((row, v) in along[i / width]) for((column, w) in across[i % width]) {
				val c = few[row * COLUMNS + column]
				l += c[0] * v * w
				a += c[1] * v * w
				b += c[2] * v * w
			}
			fromOklab(l, a, b)
		}
	}

	/** How different it looks from [other], from 0 to about 1. What is below 0.02 nobody would see behind glass. */
	fun far(other: Backdrop): Double = raw.indices.sumOf { i -> (0..2).sumOf { (raw[i][it] - other.raw[i][it]).pow(2) }.pow(.5) } / raw.size

	companion object {
		private const val COLUMNS = 16
		private const val ROWS = 9

		/** Takes the colours of a picture: 0xAARRGGBB, row by row. */
		fun of(pixels: IntArray, width: Int, height: Int): Backdrop {
			require(width >= COLUMNS && height >= ROWS && pixels.size >= width * height) { "too small" }
			val sums = Array(COLUMNS * ROWS) { IntArray(4) }
			for(y in 0 until height) for(x in 0 until width) {
				val sum = sums[y * ROWS / height * COLUMNS + x * COLUMNS / width]; val p = pixels[y * width + x]
				sum[0] += p shr 16 and 255
				sum[1] += p shr 8 and 255
				sum[2] += p and 255
				sum[3]++
			}
			return Backdrop(Array(sums.size) { i -> sums[i].let { (r, g, b, n) -> toOklab(r.toDouble() / n, g.toDouble() / n, b.toDouble() / n) } })
		}

		/** Without footage: water and leaves. */
		val PLAIN: Backdrop by lazy {
			val width = COLUMNS * 4; val height = ROWS * 4
			class Light(val x: Double, val y: Double, val size: Double, val colour: Int)
			val lights = listOf(Light(.05, .0, .75, 0x2cc0b0), Light(1.0, .1, .65, 0x2a6fc4), Light(.85, 1.0, .6, 0x3fae84), Light(.1, 1.0, .6, 0x0b3458), Light(.5, .3, .3, 0x8fe6d6))
			of(IntArray(width * height) { i ->
				val c = doubleArrayOf(0x17.toDouble(), 0x60.toDouble(), 0x6a.toDouble())
				for(l in lights) {
					val much = max(0.0, 1 - hypot(i % width + .5 - l.x * width, i / width + .5 - l.y * height) / (l.size * width))
					for(k in 0..2) c[k] += ((l.colour shr 16 - 8 * k and 255) - c[k]) * much
				}
				c.fold(255) { all, v -> all shl 8 or v.roundToInt() }
			}, width, height)
		}

		// How much each of the few colours counts at each place along one side: a curve without kinks through them.
		private fun weights(few: Int, many: Int): List<List<Pair<Int, Double>>> = List(many) { i ->
			val x = (i + .5) / many * few - .5; val first = floor(x).toInt() - 1; val t = x - floor(x)
			listOf((1 - t).pow(3) / 6, (3 * t.pow(3) - 6 * t.pow(2) + 4) / 6, (-3 * t.pow(3) + 3 * t.pow(2) + 3 * t + 1) / 6, t.pow(3) / 6)
				.mapIndexed { k, w -> (first + k).coerceIn(0, few - 1) to w }
		}

		private fun toLinear(c: Double): Double = (c / 255).let { if(it <= .04045) it / 12.92 else ((it + .055) / 1.055).pow(2.4) }
		private fun fromLinear(c: Double): Int = (255 * (if(c <= 0) .0 else if(c >= 1) 1.0 else if(c <= .0031308) 12.92 * c else 1.055 * c.pow(1 / 2.4) - .055)).roundToInt()
		/** Colours as lightness, a and b in Oklab, where a mixture of two looks as if it was between them. */
		private fun toOklab(red: Double, green: Double, blue: Double): DoubleArray {
			val r = toLinear(red); val g = toLinear(green); val b = toLinear(blue)
			val l = cbrt(.4122214708 * r + .5363325363 * g + .0514459929 * b)
			val m = cbrt(.2119034982 * r + .6806995451 * g + .1073969566 * b)
			val s = cbrt(.0883024619 * r + .2817188376 * g + .6299787005 * b)
			return doubleArrayOf(.2104542553 * l + .793617785 * m - .0040720468 * s, 1.9779984951 * l - 2.428592205 * m + .4505937099 * s, .0259040371 * l + .7827717662 * m - .808675766 * s)
		}
		private fun fromOklab(light: Double, a: Double, b: Double): Int {
			val l = (light + .3963377774 * a + .2158037573 * b).pow(3); val m = (light - .1055613458 * a - .0638541728 * b).pow(3); val s = (light - .0894841775 * a - 1.291485548 * b).pow(3)
			return (255 shl 24) or (fromLinear(4.0767416621 * l - 3.3077115913 * m + .2309699292 * s) shl 16) or
				(fromLinear(-1.2684380046 * l + 2.6097574011 * m - .3413193965 * s) shl 8) or fromLinear(-.0041960863 * l - .7034186147 * m + 1.707614701 * s)
		}
	}
}
