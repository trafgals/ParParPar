package io.github.trafgals.dmid

import android.app.Activity
import android.content.Intent
import android.net.ConnectivityManager
import android.net.Network
import android.net.Uri
import android.os.Bundle
import android.view.KeyEvent
import android.view.View
import android.widget.Button
import android.widget.TextView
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
import io.github.trafgals.dmid.core.Link
import io.github.trafgals.dmid.core.NntpException
import io.github.trafgals.dmid.core.Pool
import io.github.trafgals.dmid.core.Reader
import java.io.IOException
import kotlin.concurrent.thread
import kotlin.math.abs

@OptIn(UnstableApi::class)
class PlayerActivity : Activity() {
	private lateinit var store: Store
	private lateinit var link: Link
	private lateinit var view: PlayerView
	private lateinit var facts: TextView
	private var player: ExoPlayer? = null
	private var pool: Pool? = null
	private var reader: Reader? = null
	private var paused = false

	override fun onCreate(state: Bundle?) {
		super.onCreate(state)
		store = Store(this)
		link = Link.parse(intent.getStringExtra(MainActivity.LINK)!!)
		paused = state?.getBoolean("paused") ?: false
		setContentView(R.layout.player)
		view = findViewById(R.id.view)
		facts = findViewById(R.id.facts)
		WindowCompat.setDecorFitsSystemWindows(window, false)
		WindowCompat.getInsetsController(window, view).run {
			systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
			hide(WindowInsetsCompat.Type.systemBars())
		}
		view.setControllerVisibilityListener(PlayerView.ControllerVisibilityListener { facts.visibility = it })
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
		val pool = Pool(server).also { pool = it }
		val reader = Reader(link, pool, memory / 3).also { reader = it }
		val source = ProgressiveMediaSource.Factory(DataSource.Factory { DmidDataSource(reader, link.length) },
			DefaultExtractorsFactory().setConstantBitrateSeekingEnabled(true)).setLoadErrorHandlingPolicy(errorPolicy)
		player = ExoPlayer.Builder(this, DefaultRenderersFactory(this).setEnableDecoderFallback(true), source)
			.setLoadControl(DefaultLoadControl.Builder().setTargetBufferBytes(minOf(memory / 6, 64L shl 20).toInt())
				.setPrioritizeTimeOverSizeThresholds(false).build())
			.setAudioAttributes(AudioAttributes.DEFAULT, true)
			.setHandleAudioBecomingNoisy(true)
			.setSeekBackIncrementMs(10000).setSeekForwardIncrementMs(10000)
			.build().also {
				it.addListener(events)
				view.player = it
				it.setMediaItem(MediaItem.fromUri(Uri.Builder().scheme("dmid").authority("video").appendPath(link.name).build()), store.position(link))
				it.playWhenReady = !paused
				it.prepare()
			}
		getSystemService(ConnectivityManager::class.java).registerDefaultNetworkCallback(network)
		update.run()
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
		val pool = pool; val reader = reader
		thread { // closing an encrypted connection sends something, which is not allowed here
			pool?.close()
			reader?.close()
		}
	}

	private fun savePosition() {
		val p = player ?: return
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
			val r = reader ?: return
			val lines = arrayListOf(link.name.ifBlank { getString(R.string.untitled) })
			if(r.repaired > 0) lines.add(resources.getQuantityString(R.plurals.repaired, r.repaired, r.repaired))
			if(r.unrecoverable > 0) lines.add(resources.getQuantityString(R.plurals.lost, r.unrecoverable, r.unrecoverable))
			val text = lines.joinToString("\n")
			if(!facts.text.contentEquals(text)) facts.text = text // setting it again would disturb screen readers
			if(++ticks % 10 == 0) savePosition() // the app may be ended without notice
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

		override fun onIsPlayingChanged(isPlaying: Boolean) {
			view.keepScreenOn = isPlaying
			// A picture that cannot be shown stays missing while the sound plays.
			if(isPlaying && !noPicture) showProblem(null)
		}

		override fun onTracksChanged(tracks: Tracks) {
			// Without this, an unsupported picture would just stay black.
			val video = tracks.groups.firstOrNull { it.type == C.TRACK_TYPE_VIDEO }
			noPicture = video != null && !tracks.isTypeSupported(C.TRACK_TYPE_VIDEO, true)
			if(noPicture) showProblem(getString(R.string.no_picture, describe(video!!.getTrackFormat(0))))
		}

		override fun onPlayerError(error: PlaybackException) {
			val causes = generateSequence(error as Throwable) { it.cause }
			// Its message is meant for the viewer and names the server; what lies below it does not.
			val cause = causes.firstOrNull { it is NntpException } ?: causes.lastOrNull { it is IOException }
			val format = (error as? ExoPlaybackException)?.rendererFormat
			val again = { player?.run { prepare(); play() }; Unit }
			when(error.errorCode) {
				PlaybackException.ERROR_CODE_DECODER_INIT_FAILED, PlaybackException.ERROR_CODE_DECODER_QUERY_FAILED,
				PlaybackException.ERROR_CODE_DECODING_FORMAT_EXCEEDS_CAPABILITIES, PlaybackException.ERROR_CODE_DECODING_FORMAT_UNSUPPORTED ->
					showProblem(getString(R.string.error_codec, describe(format)), again)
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
					showProblem(getString(R.string.error_format), again)
				else -> showProblem(cause?.message ?: getString(R.string.error_other, error.errorCodeName), again, server = cause is NntpException)
			}
		}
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
