package io.github.trafgals.dmid

import android.annotation.SuppressLint
import android.app.Activity
import android.os.Build
import android.view.GestureDetector
import android.view.KeyEvent
import android.view.MotionEvent
import android.view.View
import android.view.accessibility.AccessibilityManager
import android.widget.ImageButton
import android.widget.TextView
import androidx.annotation.OptIn
import androidx.core.view.isVisible
import androidx.media3.common.C
import androidx.media3.common.Player
import androidx.media3.common.util.UnstableApi
import androidx.media3.common.util.Util
import androidx.media3.ui.TimeBar
import kotlin.math.min

/**
 * The buttons over the film. While it plays they go away by themselves, but not from under a finger. [look] is told
 * which place in the film the viewer is looking at, in milliseconds.
 */
@OptIn(UnstableApi::class)
@SuppressLint("ClickableViewAccessibility") // whoever cannot see the film always has the buttons
class Controls(private val activity: Activity, private val full: () -> Unit, private val look: (Long) -> Unit) {
	private val root: View = activity.findViewById(R.id.root)
	private val screen: View = activity.findViewById(R.id.screen)
	private val all: View = activity.findViewById(R.id.controls)
	private val play: ImageButton = activity.findViewById(R.id.play)
	private val bar: Track = activity.findViewById(R.id.bar)
	private val time: TextView = activity.findViewById(R.id.time)
	private val wait: View = activity.findViewById(R.id.looking)
	private val access = activity.getSystemService(AccessibilityManager::class.java)

	var player: Player? = null
		set(p) {
			field = p
			update()
		}
	/** Not while the player has stopped because of a problem: they would only be in the way of what can be chosen then. */
	var enabled = true
		set(on) {
			field = on
			if(on) show() else hide(0)
		}
	/** There is nothing to see in the film that they could hide. */
	var stay = false
		set(on) {
			if(field == on) return
			field = on
			show() // they may be about to go away
		}
	/** Something has to be found out before there is anything to play. */
	var busy = false
		set(on) {
			field = on
			update()
		}
	private var moving = false
	private var touched = false

	init {
		play.setOnClickListener { toggle() }
		activity.findViewById<View>(R.id.back10).setOnClickListener { jump(-STEP) }
		activity.findViewById<View>(R.id.on10).setOnClickListener { jump(STEP) }
		activity.findViewById<View>(R.id.full).setOnClickListener { full() }
		bar.setKeyTimeIncrement(STEP)
		bar.addListener(object : TimeBar.OnScrubListener {
			override fun onScrubStart(bar: TimeBar, position: Long) {
				moving = true
				onScrubMove(bar, position)
			}
			override fun onScrubMove(bar: TimeBar, position: Long) {
				say(position)
				look(position)
			}
			override fun onScrubStop(bar: TimeBar, position: Long, canceled: Boolean) {
				moving = false
				if(!canceled) player?.seekTo(position)
				update()
				show()
			}
		})
		val gestures = GestureDetector(activity, object : GestureDetector.SimpleOnGestureListener() {
			override fun onDown(e: MotionEvent) = true
			override fun onSingleTapConfirmed(e: MotionEvent): Boolean {
				if(all.isVisible) hide() else show()
				return true
			}
			override fun onDoubleTap(e: MotionEvent): Boolean {
				if(e.x < screen.width / 3f) jump(-STEP) else if(e.x > screen.width * 2 / 3f) jump(STEP) else toggle()
				return true
			}
		})
		screen.setOnTouchListener { _, e -> enabled && gestures.onTouchEvent(e) }
		// In the middle of the film, unless there is so little room that the panel would lie over them.
		val panel: View = activity.findViewById(R.id.panel); val middle: View = activity.findViewById(R.id.middle)
		panel.clipToOutline = true // the stills in it, at its corners
		all.addOnLayoutChangeListener { _, _, _, _, _, _, _, _, _ ->
			middle.translationY = min(0f, panel.top - activity.dp(16) - middle.bottom.toFloat())
			wait.translationY = middle.translationY + (middle.top + middle.bottom - screen.height) / 2f
		}
	}

	private val leave = Runnable { hide() }
	fun show() {
		if(!enabled) return
		if(!all.isVisible) {
			all.isVisible = true
			update()
		}
		all.animate().cancel()
		all.animate().alpha(1f).setDuration(140).withEndAction(null)
		linger()
	}
	private fun hide(within: Long = 260) {
		all.removeCallbacks(leave)
		if(all.hasFocus()) root.requestFocus()
		if(enabled && access.isTouchExplorationEnabled) return
		all.animate().alpha(0f).setDuration(within).withEndAction { all.isVisible = false }
	}
	/** From now on they stay for as long as people usually need. */
	private fun linger() {
		all.removeCallbacks(leave)
		val p = player ?: return
		if(stay || moving || touched || !p.playWhenReady || p.playbackState == Player.STATE_ENDED) return
		all.postDelayed(leave, if(Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) access.getRecommendedTimeoutMillis(PATIENCE, AccessibilityManager.FLAG_CONTENT_CONTROLS).toLong() else PATIENCE.toLong())
	}
	/** Every touch on the screen goes through here first. */
	fun touch(e: MotionEvent) {
		if(e.actionMasked != MotionEvent.ACTION_DOWN && e.actionMasked != MotionEvent.ACTION_UP && e.actionMasked != MotionEvent.ACTION_CANCEL) return
		touched = e.actionMasked == MotionEvent.ACTION_DOWN
		if(all.isVisible) linger()
	}

	private fun toggle() {
		player?.let(Util::handlePlayPauseButtonAction)
		show()
	}
	fun jump(by: Long) {
		val p = player ?: return
		p.seekTo((p.currentPosition + by).coerceIn(0, if(p.duration > 0) p.duration else Long.MAX_VALUE))
		update()
		show()
	}

	/** Keys work wherever the focus is, unless it is on a button. */
	fun key(e: KeyEvent): Boolean {
		val p = player
		if(p == null || !enabled) return false
		val free = activity.currentFocus.let { it == null || it === root }
		val work: () -> Unit = when(e.keyCode) {
			KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE, KeyEvent.KEYCODE_HEADSETHOOK, KeyEvent.KEYCODE_K -> ::toggle
			KeyEvent.KEYCODE_MEDIA_PLAY -> ({ Util.handlePlayButtonAction(p) })
			KeyEvent.KEYCODE_MEDIA_PAUSE, KeyEvent.KEYCODE_MEDIA_STOP -> ({ p.pause() })
			KeyEvent.KEYCODE_MEDIA_REWIND, KeyEvent.KEYCODE_J -> ({ jump(-STEP) })
			KeyEvent.KEYCODE_MEDIA_FAST_FORWARD, KeyEvent.KEYCODE_L -> ({ jump(STEP) })
			KeyEvent.KEYCODE_F -> full
			KeyEvent.KEYCODE_SPACE -> if(free) ::toggle else return false
			KeyEvent.KEYCODE_DPAD_LEFT -> if(free) ({ jump(-STEP) }) else return false
			KeyEvent.KEYCODE_DPAD_RIGHT -> if(free) ({ jump(STEP) }) else return false
			KeyEvent.KEYCODE_DPAD_UP, KeyEvent.KEYCODE_DPAD_DOWN, KeyEvent.KEYCODE_DPAD_CENTER, KeyEvent.KEYCODE_ENTER -> if(all.isVisible || !free) return false else ({
				show()
				play.requestFocus()
			})
			else -> return false
		}
		if(e.action == KeyEvent.ACTION_DOWN) {
			if(e.repeatCount == 0 || e.keyCode == KeyEvent.KEYCODE_DPAD_LEFT || e.keyCode == KeyEvent.KEYCODE_DPAD_RIGHT) work()
			show()
		}
		return true
	}

	private val spin = Runnable { wait.isVisible = true }
	private var spins = false
	/** Shows how things are, and once more after a moment while that keeps changing. */
	fun update() {
		all.removeCallbacks(again)
		val p = player
		val waits = busy || (p != null && p.playWhenReady && p.playbackState == Player.STATE_BUFFERING)
		if(waits != spins) {
			spins = waits
			wait.removeCallbacks(spin)
			if(waits) wait.postDelayed(spin, if(busy) 0 else 400) else wait.isVisible = false
		}
		if(p == null || !all.isVisible) return
		val over = p.playbackState == Player.STATE_ENDED; val plays = p.playWhenReady && !over
		if(play.tag != (if(over) null else plays)) {
			play.tag = if(over) null else plays
			play.setImageResource(if(over) R.drawable.ic_again else if(plays) R.drawable.ic_pause else R.drawable.ic_play)
			play.contentDescription = activity.getString(if(plays) R.string.pause else R.string.play)
		}
		val long = p.duration.takeIf { it != C.TIME_UNSET } ?: 0
		bar.setDuration(long)
		bar.setBufferedPosition(p.bufferedPosition)
		if(!moving) {
			bar.setPosition(p.currentPosition)
			say(p.currentPosition)
		}
		if(plays) all.postDelayed(again, 250)
	}
	private val again = Runnable { update() }

	private fun say(position: Long) {
		val long = player?.duration?.takeIf { it > 0 } ?: 0
		val text = if(long > 0) activity.getString(R.string.time, clock(position.coerceAtMost(long) / 1000), clock(long / 1000)) else clock(position / 1000)
		if(!time.text.contentEquals(text)) time.text = text
	}

	private companion object {
		const val STEP = 10000L
		const val PATIENCE = 3000
	}
}
