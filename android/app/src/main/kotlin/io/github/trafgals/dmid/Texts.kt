package io.github.trafgals.dmid

import android.content.Context
import android.text.format.DateUtils
import android.text.format.Formatter
import io.github.trafgals.dmid.core.Entry
import io.github.trafgals.dmid.core.LibraryFile
import io.github.trafgals.dmid.core.Phase
import io.github.trafgals.dmid.core.Spoken
import io.github.trafgals.dmid.core.Transfer
import java.time.LocalDate
import java.time.LocalDateTime
import java.time.format.DateTimeFormatter
import java.time.format.FormatStyle
import java.util.Locale
import kotlin.math.abs

/** A length of time as clocks show it, like 0:05 or 1:02:03. */
fun clock(seconds: Long): String = DateUtils.formatElapsedTime(seconds).let { if(it.length == 5 && it[0] == '0') it.drop(1) else it }

/** What a transfer is doing, in words. The same as in the desktop app, see desktop/page/desktop.js. */
class Texts(private val context: Context) {
	private val app = context.applicationContext as App
	private fun say(id: Int, vararg with: Any?) = context.getString(id, *with)
	private fun percent(share: Double) = (share * 100).toInt().coerceIn(0, 100)
	fun size(bytes: Long): String = Formatter.formatShortFileSize(context, bytes)
	/** A time in milliseconds. Null if nobody knows it. */
	fun time(ms: Long): String? = if(ms > 0) clock((ms + 500) / 1000) else null

	private fun left(seconds: Long): String? = when {
		seconds <= 0 -> null
		seconds < 60 -> say(R.string.left_moment)
		seconds < 3600 -> ((seconds + 30) / 60).toInt().let { context.resources.getQuantityString(R.plurals.left_minutes, it, it) }
		seconds < 48 * 3600 -> say(R.string.left_hours, seconds / 3600, seconds % 3600 / 60)
		else -> (seconds / 86400).toInt().let { context.resources.getQuantityString(R.plurals.left_days, it, it) }
	}

	/** How far somebody has got in a film. The same as on the web page, see lib/dmid/page/series.js. */
	fun left(e: Entry): String = when {
		e.at == 0L -> say(if(e.sent > 0) R.string.tv_sent_mark else R.string.is_next)
		e.duration <= e.at -> say(R.string.begun)
		e.duration - e.at < 60 -> say(R.string.almost_over)
		else -> say(R.string.min_left, (e.duration - e.at + 30) / 60)
	}
	/** An episode with its number. */
	fun name(f: LibraryFile): String = listOfNotNull(f.number.takeIf { f.series != null }, f.title.ifEmpty { say(R.string.untitled) }).joinToString(DOT)
	/** Everything that a library says of a file. */
	fun said(f: LibraryFile): List<Pair<String, String>> = listOfNotNull(
		f.artist?.let { Pair(say(R.string.artist), it) },
		f.series?.let { series -> Pair(say(if(f.sound) R.string.album else R.string.series), listOfNotNull(series, f.season?.let { say(if(f.sound) R.string.in_disc else R.string.in_season, it) },
			f.episode?.let { say(if(f.sound) R.string.in_track else R.string.in_episode, it) }).joinToString(", ")) },
		f.date?.let { Pair(say(R.string.date), date(it)) },
		f.place?.let { (north, east) -> Pair(say(R.string.place), String.format(Locale.getDefault(), "%.4f\u00b0 %s, %.4f\u00b0 %s", abs(north), if(north < 0) "S" else "N", abs(east), if(east < 0) "W" else "E")) }
	) + f.details
	/** The day of a time in seconds since 1970 */
	fun day(time: Long): String = DateUtils.formatDateTime(context, time * 1000, DateUtils.FORMAT_SHOW_DATE or DateUtils.FORMAT_SHOW_YEAR or DateUtils.FORMAT_ABBREV_MONTH)
	private fun date(text: String): String {
		val day = LocalDate.parse(text.take(10)).format(DateTimeFormatter.ofLocalizedDate(FormatStyle.LONG))
		return if(text.length == 10) day else day + ", " + LocalDateTime.parse(text).format(DateTimeFormatter.ofLocalizedTime(FormatStyle.SHORT))
	}
	/** What to call sound track or subtitles number [n]. [forced]: they only say what is foreign. */
	fun name(what: Spoken, forced: Boolean, n: Int, sound: Boolean): String {
		val language = what.language.takeIf { it.isNotEmpty() }?.let { Locale.forLanguageTag(it).displayName }?.replaceFirstChar { it.titlecase(Locale.getDefault()) }
		return listOfNotNull(language?.ifEmpty { null } ?: say(if(sound) R.string.track else R.string.subtitles_n, n + 1).takeIf { what.title.isEmpty() }, what.title.ifEmpty { null }, if(forced) say(R.string.forced) else null).distinct().joinToString(", ")
	}

	/** Why nothing goes on. */
	fun waiting(): String = say(if(!app.online) R.string.waits_network else if(!app.allowed) R.string.waits_wifi else R.string.waits)

	/** In a line of a notification. */
	fun short(t: Transfer): String = when {
		t.check != null -> care(t.check!!).orEmpty()
		t.state != Transfer.State.WORKING -> waiting()
		t.problem != null -> t.problem!!
		t.phase == null -> say(R.string.starting)
		onlySmall(t) -> small(t) ?: say(R.string.original_there)
		t.part != null -> part(t)
		t.phase == Phase.CHECKING -> say(R.string.checking, percent(checked(t)))
		else -> listOfNotNull("${percent(t.share)}%", left(t.left)).joinToString(DOT)
	}
	/** Whether the original has been uploaded and checked, but not yet its smaller versions. */
	private fun onlySmall(t: Transfer) = t.upload && t.share >= .98 && t.small?.step in MAKING
	// The queue counts checking as a small part at the end.
	private fun checked(t: Transfer) = ((t.share - .97) / .02).coerceIn(0.0, 1.0)
	private fun part(t: Transfer) = say(if(t.phase == Phase.PREPARING) R.string.preparing else R.string.rescuing, percent(t.part!!))

	fun about(t: Transfer): String {
		val kinds = t.small?.names.orEmpty().joinToString(", ")
		return when(t.state) {
			Transfer.State.DONE -> when {
				!t.upload -> say(R.string.saved, size(t.size))
				kinds.isNotEmpty() -> say(R.string.uploaded_with, size(t.size), kinds)
				else -> say(R.string.uploaded, size(t.size))
			}
			Transfer.State.PAUSED -> say(R.string.paused, percent(t.share))
			Transfer.State.FAILED -> t.problem.orEmpty()
			Transfer.State.WAITING -> t.problem?.takeIf { app.allowed }?.let { say(R.string.again_by_itself, it.trimEnd('.')) } ?: waiting()
			Transfer.State.WORKING -> when {
				t.problem != null -> say(R.string.again_by_itself, t.problem!!.trimEnd('.'))
				onlySmall(t) -> say(R.string.original_there)
				t.phase == null -> say(R.string.starting)
				t.part != null -> part(t)
				t.phase == Phase.CHECKING -> say(R.string.checking, percent(checked(t)))
				else -> listOfNotNull(listOfNotNull(say(R.string.so_far, size((t.share / .97 * t.size).toLong().coerceAtMost(t.size)), size(t.size)),
					if(t.speed > 0) say(R.string.per_second, size(t.speed)) else null).joinToString(DOT), left(t.left)).joinToString("\n")
			}
		}
	}

	/** Everything else. Null if there is nothing to say. */
	fun more(t: Transfer): String? = listOfNotNull(small(t), t.check?.let(::care)).joinToString("\n").ifEmpty { null }

	/** How an upload is that is done, as far as anybody knows. */
	private fun care(c: Transfer.Check): String? {
		if(c.going) return c.error ?: say(when(c.phase) {
			Phase.PREPARING -> R.string.preparing
			Phase.SENDING, Phase.RESCUING -> R.string.check_mending
			else -> R.string.check_going
		}, percent(c.share))
		if(c.asked) return if(!app.allowed) waiting() else c.error?.let { say(R.string.again_by_itself, it.trimEnd('.')) } ?: say(R.string.waits)
		val then = DateUtils.getRelativeTimeSpanString(c.at, System.currentTimeMillis(), DateUtils.DAY_IN_MILLIS, DateUtils.FORMAT_ABBREV_MONTH)
		fun count(id: Int, n: Int) = context.resources.getQuantityString(id, n, n, then)
		val state = when(c.state) {
			Transfer.Check.State.NEW -> say(R.string.check_new)
			Transfer.Check.State.FINE -> if(c.restored > 0) count(R.plurals.check_mended, c.restored) else say(R.string.check_fine, then)
			Transfer.Check.State.MISSING -> count(R.plurals.check_missing, c.missing - c.restored)
			Transfer.Check.State.UNSURE -> say(R.string.check_unsure, then)
			Transfer.Check.State.LOST -> say(R.string.check_lost, size(c.lost), then)
		}
		val why = if(c.state == Transfer.Check.State.FINE) null else c.problem ?: when {
			c.more -> say(R.string.check_more)
			c.state != Transfer.Check.State.LOST -> null
			else -> say(if(c.stranded) R.string.check_stranded else R.string.check_beyond)
		}
		return listOfNotNull(c.error?.let { say(R.string.check_failed, it) }, state, why).joinToString("\n").ifEmpty { null }
	}

	/** About its smaller versions, or what a download could not get. */
	private fun small(t: Transfer): String? {
		if(t.lost > 0) return say(R.string.lost_bytes, size(t.lost))
		val small = t.small ?: return null; val over = t.state == Transfer.State.DONE
		return when(small.step) {
			Transfer.Step.WAITING -> null
			Transfer.Step.MAKING -> if(t.state == Transfer.State.WORKING) say(R.string.small_making, percent(small.done)) else null
			Transfer.Step.SENDING -> if(t.state == Transfer.State.WORKING) say(R.string.small_sending, percent(small.done)) else null
			Transfer.Step.READY -> if(over || small.names.isEmpty()) null else say(R.string.small_ready, small.names.joinToString(", "))
			Transfer.Step.NEEDLESS -> say(R.string.small_needless)
			Transfer.Step.FAILED -> say(R.string.small_failed, small.problem)
		}
	}

	companion object {
		/** Between two details. It can end a line, but not begin one. */
		const val DOT = "\u00a0\u00b7 "
		private val MAKING = setOf(Transfer.Step.WAITING, Transfer.Step.MAKING, Transfer.Step.SENDING)
	}
}
