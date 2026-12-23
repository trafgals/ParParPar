package io.github.trafgals.dmid

import android.app.Activity
import android.app.AlertDialog
import android.content.Intent
import android.net.ConnectivityManager
import android.net.Network
import android.net.Uri
import android.os.Bundle
import android.os.SystemClock
import android.view.KeyEvent
import android.view.View
import android.widget.Button
import android.widget.TextView
import android.widget.Toast
import androidx.annotation.OptIn
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import androidx.media3.common.AudioAttributes
import androidx.media3.common.C
import androidx.media3.common.Format
import androidx.media3.common.MediaItem
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.common.Tracks
import androidx.media3.common.util.UnstableApi
import androidx.media3.datasource.DataSource
import androidx.media3.exoplayer.DefaultLoadControl
import androidx.media3.exoplayer.DefaultRenderersFactory
import androidx.media3.exoplayer.ExoPlaybackException
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.source.ProgressiveMediaSource
import androidx.media3.exoplayer.upstream.DefaultLoadErrorHandlingPolicy
import androidx.media3.exoplayer.upstream.LoadErrorHandlingPolicy
import androidx.media3.extractor.DefaultExtractorsFactory
import androidx.media3.ui.PlayerView
import androidx.recyclerview.widget.RecyclerView
import io.github.trafgals.dmid.core.Chooser
import io.github.trafgals.dmid.core.Link
import io.github.trafgals.dmid.core.NntpException
import io.github.trafgals.dmid.core.Pool
import io.github.trafgals.dmid.core.Reader
import io.github.trafgals.dmid.core.Version
import io.github.trafgals.dmid.core.VersionList
import java.io.IOException
import kotlin.concurrent.thread
import kotlin.math.abs

@OptIn(UnstableApi::class)
class PlayerActivity : Activity() {
	private lateinit var store: Store
	private lateinit var link: Link
	private lateinit var view: PlayerView
	private lateinit var facts: TextView
	private lateinit var top: View
	private lateinit var quality: Button
	private lateinit var stripView: RecyclerView
	private var player: ExoPlayer? = null
	// Other threads look at these to see whether their work is still needed.
	@Volatile private var pool: Pool? = null
	@Volatile private var reader: Reader? = null
	@Volatile private var tried: Pair<Version, Reader>? = null // keeps what a try fetched
	private var strip: Strip? = null
	private var paused = false

	// What there is to play. Kept while the app is in the background.
	private var looked = false
	private var list: VersionList? = null
	private var chooser: Chooser? = null
	private var playing: Version? = null

	override fun onCreate(state: Bundle?) {
		super.onCreate(state)
		store = Store(this)
		link = Link.parse(intent.getStringExtra(MainActivity.LINK)!!)
		paused = state?.getBoolean("paused") ?: false
		setContentView(R.layout.player)
		view = findViewById(R.id.view)
		facts = findViewById(R.id.facts)
		top = findViewById(R.id.top)
		stripView = findViewById(R.id.strip)
		quality = findViewById(R.id.quality)
		quality.setOnClickListener { showQualities() }
		WindowCompat.setDecorFitsSystemWindows(window, false)
		WindowCompat.getInsetsController(window, view).run {
			systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
			hide(WindowInsetsCompat.Type.systemBars())
		}
		view.setControllerVisibilityListener(PlayerView.ControllerVisibilityListener { showBars(it) })
		stripView.addOnScrollListener(object : RecyclerView.OnScrollListener() {
			// The controls disappear after a while, but not from under the viewer's finger.
			override fun onScrollStateChanged(v: RecyclerView, state: Int) = view.showController()
		})
		findViewById<View>(R.id.server).setOnClickListener {
			startActivity(Intent(this, SettingsActivity::class.java).putExtra(MainActivity.LINK, link.canonical()))
			finish()
		}
	}

	// Keys control the player wherever the focus is, unless there is a button to press.
	override fun dispatchKeyEvent(event: KeyEvent): Boolean =
		(findViewById<View>(R.id.problem).visibility != View.VISIBLE && view.dispatchKeyEvent(event)) || super.dispatchKeyEvent(event)

	override fun onSaveInstanceState(state: Bundle) {
		super.onSaveInstanceState(state)
		state.putBoolean("paused", paused)
	}

	// The player holds a decoder and connections, so it only exists while it can be seen.
	override fun onStart() {
		super.onStart()
		val server = store.server ?: return finish()
		val memory = Runtime.getRuntime().maxMemory()
		pool = Pool(server)
		player = ExoPlayer.Builder(this, DefaultRenderersFactory(this).setEnableDecoderFallback(true))
			.setLoadControl(DefaultLoadControl.Builder().setTargetBufferBytes(minOf(memory / 6, 64L shl 20).toInt())
				.setPrioritizeTimeOverSizeThresholds(false).build())
			.setAudioAttributes(AudioAttributes.DEFAULT, true)
			.setHandleAudioBecomingNoisy(true)
			.setSeekBackIncrementMs(10000).setSeekForwardIncrementMs(10000)
			.build().also {
				it.addListener(events)
				view.player = it
				it.playWhenReady = !paused
			}
		begin()
		getSystemService(ConnectivityManager::class.java).registerDefaultNetworkCallback(network)
		update.run()
	}

	/** Finds out what there is to play, and plays it. */
	private fun begin() {
		val pool = pool ?: return
		findViewById<View>(R.id.looking).visibility = if(looked) View.GONE else View.VISIBLE
		if(looked) return load(wanted(null), store.position(link))
		thread {
			// If the server cannot be asked, playing the original will tell the viewer why.
			val (found, sure) = try { Pair(VersionList.fetch(link, pool) { this.pool === pool }, true) } catch(e: IOException) { Pair(null, false) }
			runOnUiThread {
				if(this.pool !== pool) return@runOnUiThread
				looked = sure
				list = found
				chooser = Chooser(found?.all ?: listOf(Version(link, 0, 0, 0)))
				findViewById<View>(R.id.looking).visibility = View.GONE
				load(wanted(null), store.position(link))
			}
		}
	}

	private fun wanted(current: Version?): Version =
		chooser!!.wanted(SystemClock.elapsedRealtime(), current, player!!.currentPosition, pool!!.speed, metered())
	private fun metered() = getSystemService(ConnectivityManager::class.java).isActiveNetworkMetered

	private fun load(version: Version, position: Long) {
		val pool = pool ?: return; val player = player ?: return
		val before = reader
		val kept = tried?.takeIf { it.first === version }?.second
		val reader = (kept ?: newReader(version, pool)).also { reader = it }
		if(kept != null) tried = null else forgetTried()
		playing = version
		events.moved()
		val source = ProgressiveMediaSource.Factory(DataSource.Factory { DmidDataSource(reader, version.link.length) },
			DefaultExtractorsFactory().setConstantBitrateSeekingEnabled(true)).setLoadErrorHandlingPolicy(errorPolicy)
		player.setMediaSource(source.createMediaSource(MediaItem.fromUri(Uri.Builder().scheme("dmid").authority("video").appendPath(version.link.name).build())), position)
		player.prepare()
		if(before != null) thread { before.close() }
		showQuality()
	}

	private fun newReader(version: Version, pool: Pool) = Reader(version.link, pool, Runtime.getRuntime().maxMemory() / 3)
	private fun forgetTried() {
		val reader = tried?.second ?: return
		tried = null
		thread { reader.close() }
	}

	private fun showBars(visibility: Int) {
		top.visibility = visibility
		stripView.visibility = if(strip == null) View.GONE else visibility
	}

	private fun name(v: Version) = when {
		v !== list?.original -> v.label!!
		v.label == null -> getString(R.string.quality_original)
		else -> getString(R.string.quality_original_size, v.label)
	}
	private fun showQuality() {
		val chooser = chooser ?: return; val playing = playing ?: return
		quality.visibility = if(list?.versions.isNullOrEmpty()) View.GONE else View.VISIBLE
		if(list == null) return
		val text = if(chooser.choice == null) getString(R.string.quality_auto_now, name(playing)) else name(playing)
		if(!quality.text.contentEquals(text)) quality.text = text
		quality.contentDescription = getString(R.string.quality) + ": " + text
	}
	private fun mbit(bits: Double) = getString(R.string.mbit, bits / 1e6)
	private fun showQualities() {
		val list = list ?: return; val chooser = chooser ?: return
		val speed = pool?.speed ?: 0
		val names = listOf(getString(if(metered()) R.string.quality_auto_metered else R.string.quality_auto_text)) +
			list.all.map { if(it.bitrate > 0) getString(R.string.quality_rate, name(it), mbit(it.bitrate.toDouble())) else name(it) }
		AlertDialog.Builder(this).setTitle(if(speed > 0) getString(R.string.quality_speed, mbit(speed * 8.0)) else getString(R.string.quality))
			.setSingleChoiceItems(names.toTypedArray(), list.all.indexOf(chooser.choice) + 1) { dialog, i ->
				dialog.dismiss()
				chooser.choice = if(i == 0) null else list.all[i - 1]
				showProblem(null)
				choose()
				showQuality()
			}.show()
	}

	/** Changes to another version if that is better now. */
	private fun choose() {
		val now = playing ?: return; val player = player ?: return
		val next = wanted(now)
		if(next !== now) load(next, player.currentPosition)
	}

	/** While a small version plays well, tries whether the line can carry a better one. */
	private fun tryBetter() {
		val pool = pool ?: return; val player = player ?: return; val now = playing ?: return
		val left = player.duration - player.currentPosition
		if(!player.isPlaying || left <= 0) return
		val better = chooser!!.worthTrying(SystemClock.elapsedRealtime(), now, player.currentPosition, player.totalBufferedDuration, left, metered()) ?: return
		val at = player.currentPosition.toDouble() / player.duration
		forgetTried()
		val reader = newReader(better, pool).also { tried = Pair(better, it) }
		thread {
			// It may be playing before this is over.
			VersionList.tryOut(better, reader, at) { this.pool === pool && (tried?.second === reader || this.reader === reader) }
			runOnUiThread { if(tried?.second === reader && !Chooser.carries(pool.speed, better)) forgetTried() }
		}
	}

	override fun onStop() {
		super.onStop()
		val player = player ?: return
		view.removeCallbacks(update)
		getSystemService(ConnectivityManager::class.java).unregisterNetworkCallback(network)
		savePosition()
		paused = !player.playWhenReady
		view.player = null
		player.release()
		this.player = null
		forgetTried()
		val pool = pool; val reader = reader; val strip = strip
		this.pool = null
		this.reader = null
		this.strip = null
		stripView.adapter = null
		thread { // closing an encrypted connection sends something, which is not allowed here
			pool?.close()
			reader?.close()
			strip?.close()
		}
	}

	private fun savePosition() {
		val p = player ?: return
		if(p.mediaItemCount == 0) return // still looking
		// At the end, start from the beginning next time.
		store.setPosition(link, if(p.playbackState == Player.STATE_ENDED) 0 else p.currentPosition)
	}

	private val network = object : ConnectivityManager.NetworkCallback() {
		private var current: Network? = null
		override fun onAvailable(network: Network) {
			// Connections over the previous network are dead, but would take a while to notice.
			if(current != null && current != network) pool?.reset()
			current = network
		}
	}

	private val update = object : Runnable {
		private var ticks = 0
		override fun run() {
			val p = player ?: return
			val lines = arrayListOf(store.title(link).ifEmpty { getString(R.string.untitled) })
			reader?.let { r ->
				if(r.repaired > 0) lines.add(resources.getQuantityString(R.plurals.repaired, r.repaired, r.repaired))
				if(r.unrecoverable > 0) lines.add(resources.getQuantityString(R.plurals.lost, r.unrecoverable, r.unrecoverable))
			}
			val text = lines.joinToString("\n")
			if(!facts.text.contentEquals(text)) facts.text = text // setting it again would disturb screen readers
			if(++ticks % 10 == 0) savePosition() // the app may be ended without notice
			events.check()
			if(playing != null && p.playWhenReady && (p.playbackState == Player.STATE_READY || p.playbackState == Player.STATE_BUFFERING)) {
				choose()
				tryBetter()
			}
			strip?.mark(p.currentPosition)
			view.postDelayed(this, 1000)
		}
	}

	// Trying a wrong password again and again can lock an account.
	private val errorPolicy = object : DefaultLoadErrorHandlingPolicy() {
		override fun getRetryDelayMsFor(info: LoadErrorHandlingPolicy.LoadErrorInfo): Long =
			if((info.exception as? NntpException)?.kind == NntpException.Kind.AUTH) C.TIME_UNSET else super.getRetryDelayMsFor(info)
	}

	private val events = object : Player.Listener {
		private var failedAt = Long.MIN_VALUE / 2
		private var noPicture = false
		private var movedAt = 0L
		private var waitingSince = 0L // for data, in the middle of the video

		/** Waiting is normal right after a start, a jump, or a change of version. */
		fun moved() {
			movedAt = SystemClock.elapsedRealtime()
			waitingSince = 0
		}
		/** One long wait counts like a second one. */
		fun check() {
			val now = SystemClock.elapsedRealtime()
			if(waitingSince == 0L || now - waitingSince < 8000) return
			waitingSince = 0
			if(player?.playWhenReady == true) chooser?.stalled(now, playing!!)
		}

		override fun onPlaybackStateChanged(state: Int) {
			val p = player ?: return; val now = SystemClock.elapsedRealtime()
			if(state == Player.STATE_READY) {
				if(waitingSince == 0L) movedAt = maxOf(movedAt, now - 2000)
				addStrip()
			}
			waitingSince = 0
			if(state != Player.STATE_BUFFERING || !p.playWhenReady || now - movedAt < 3000) return
			waitingSince = now
			chooser?.stalled(now, playing ?: return)
		}

		override fun onPositionDiscontinuity(old: Player.PositionInfo, new: Player.PositionInfo, reason: Int) {
			if(reason == Player.DISCONTINUITY_REASON_SEEK) moved()
		}

		override fun onIsPlayingChanged(isPlaying: Boolean) {
			view.keepScreenOn = isPlaying
			// A picture that cannot be shown stays missing while the sound plays.
			if(isPlaying && !noPicture) showProblem(null)
		}

		override fun onTracksChanged(tracks: Tracks) {
			// Without this, an unsupported picture would just stay black.
			val video = tracks.groups.firstOrNull { it.type == C.TRACK_TYPE_VIDEO }
			noPicture = video != null && !tracks.isTypeSupported(C.TRACK_TYPE_VIDEO, true)
			if(noPicture && !playOther(describe(video!!.getTrackFormat(0))))
				showProblem(getString(R.string.no_picture, describe(video.getTrackFormat(0))))
		}

		override fun onPlayerError(error: PlaybackException) {
			val causes = generateSequence(error as Throwable) { it.cause }
			// Its message is meant for the viewer and names the server; what lies below it does not.
			val cause = causes.firstOrNull { it is NntpException } ?: causes.lastOrNull { it is IOException }
			val format = (error as? ExoPlaybackException)?.rendererFormat
			val again = {
				player?.play()
				if(looked) player?.prepare() else begin()
				Unit
			}
			when(error.errorCode) {
				PlaybackException.ERROR_CODE_DECODER_INIT_FAILED, PlaybackException.ERROR_CODE_DECODER_QUERY_FAILED,
				PlaybackException.ERROR_CODE_DECODING_FORMAT_EXCEEDS_CAPABILITIES, PlaybackException.ERROR_CODE_DECODING_FORMAT_UNSUPPORTED ->
					if(!playOther(describe(format))) showProblem(getString(R.string.error_codec, describe(format)), again)
				PlaybackException.ERROR_CODE_DECODING_FAILED -> player?.run {
					// Decoders also fail for reasons of their own. If the video is damaged, it fails here again.
					val before = failedAt
					failedAt = currentPosition
					if(abs(failedAt - before) > 3000) prepare()
					else showProblem(getString(R.string.error_damaged), {
						seekTo(failedAt + 10000)
						again()
					}, R.string.skip)
				}
				PlaybackException.ERROR_CODE_PARSING_CONTAINER_MALFORMED, PlaybackException.ERROR_CODE_PARSING_CONTAINER_UNSUPPORTED ->
					if(!playOther("?")) showProblem(getString(R.string.error_format), again)
				else -> showProblem(cause?.message ?: getString(R.string.error_other, error.errorCodeName), again, server = cause is NntpException)
			}
		}
	}

	/** The small versions are in a format that every phone knows. Returns false if there is none. */
	private fun playOther(what: String): Boolean {
		val now = playing ?: return false; val chooser = chooser ?: return false
		val chosen = chooser.choice != null
		if(!chooser.cannotPlay(now)) return false
		val next = wanted(null)
		if(chosen) Toast.makeText(this, getString(R.string.instead, what, name(next)), Toast.LENGTH_LONG).show()
		view.post { if(playing === now) load(next, player?.currentPosition ?: 0) } // not from within the player's own report
		return true
	}

	/** Not before the video plays: on a slow line it needs all there is. */
	private fun addStrip() {
		val stills = list?.stills ?: return; val pool = pool ?: return
		if(strip != null) return
		strip = Strip(stripView, stills, pool) { at ->
			player?.run { seekTo(at); play() }
			view.showController()
		}
		stripView.visibility = top.visibility
	}

	private fun describe(f: Format?): String {
		if(f == null) return "?"
		val kind = f.sampleMimeType?.substringAfter('/') ?: "?"
		return if(f.width > 0) "$kind, ${f.width} × ${f.height}" else kind
	}

	private fun showProblem(text: String?, action: (() -> Unit)? = null, label: Int = R.string.try_again, server: Boolean = false) {
		// With an action to choose, the player has stopped, and its buttons would only be in the way.
		view.useController = text == null || action == null
		findViewById<View>(R.id.problem).visibility = if(text == null) View.GONE else View.VISIBLE
		findViewById<TextView>(R.id.message).text = text
		findViewById<View>(R.id.server).visibility = if(server) View.VISIBLE else View.GONE
		findViewById<Button>(R.id.action).run {
			visibility = if(action == null) View.GONE else View.VISIBLE
			setText(label)
			setOnClickListener {
				showProblem(null)
				action!!()
			}
		}
	}
}
