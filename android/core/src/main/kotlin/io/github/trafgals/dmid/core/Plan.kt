package io.github.trafgals.dmid.core

import kotlin.math.ceil

/**
 * Which smaller versions of a video are worth making, and how. The same as in the command line tool, see
 * lib/dmid/convert.js. Nothing is made if the video is small enough already.
 */
class Plan private constructor(val versions: List<Small>, val stills: Stills?) {
	/** [size]: the shorter side, for example 480. [bitrate]: that of the picture, at most, in bits per second. */
	class Small(val size: Int, val width: Int, val height: Int, val bitrate: Int)
	/** One picture for every [every] seconds. */
	class Stills(val every: Int, val width: Int, val height: Int)

	companion object {
		/** The highest bitrate of each size. */
		val SIZES = sortedMapOf(240 to 350_000, 360 to 600_000, 480 to 1_000_000, 720 to 2_500_000, 1080 to 5_000_000, 1440 to 8_000_000, 2160 to 16_000_000)
		/** That of the sound. */
		const val AUDIO = 96_000
		/** Playing can begin at every so many seconds. */
		const val KEY_SECONDS = 4
		private const val STILL_SIDE = 240

		private fun even(n: Double) = maxOf(2, Math.round(n / 2).toInt() * 2)

		/** [width] and [height] as it is shown, [duration] in seconds, [bitrate] of the whole file or 0, [sizes]: those that are wanted. */
		fun of(width: Int, height: Int, duration: Double, bitrate: Long, sizes: Collection<Int>, stills: Boolean): Plan {
			val side = minOf(width, height); val versions = ArrayList<Small>()
			for(s in sizes.distinct().sorted()) {
				val most = requireNotNull(SIZES[s]) { "$s is not one of the sizes" }; val target = minOf(s, side).toDouble()
				if(bitrate > 0 && most + AUDIO > bitrate * .75) continue
				// Too large for this video: its own size with fewer bits, if there is nothing else.
				if(s > side && versions.isNotEmpty()) continue
				versions.add(Small(s, even(width * target / side), even(height * target / side), most))
			}
			// Alone only if nothing else is wanted: a video that is small enough as it is needs none.
			if(!stills || (versions.isEmpty() && sizes.isNotEmpty())) return Plan(versions, null)
			val scale = minOf(1.0, STILL_SIDE.toDouble() / maxOf(width, height))
			// One every 10 seconds, but at least 20 (if there are 20 seconds) and at most 2,000 in all.
			val every = if(duration < 200) maxOf(1, (duration / 20).toInt()) else maxOf(10, ceil(duration / 2000).toInt())
			return Plan(versions, Stills(every, even(width * scale), even(height * scale)))
		}

		/**
		 * Whether a smaller version is about as long as the video it was made [from], both in seconds. It is never exactly
		 * the same: picture and sound seldom end together, and pictures are left out. Some decoders stop in the middle, though.
		 */
		fun whole(made: Double, from: Double): Boolean = from - made <= minOf(from * .02 + 2, maxOf(from / 4, .1))

		/** Pictures per second in a smaller version: at most about 30, by leaving out every second one, and so on. */
		fun rate(fps: Double): Double = fps / ceil(fps / 30.5)
	}
}
