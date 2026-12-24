package io.github.trafgals.dmid

import android.content.res.Configuration
import android.graphics.Bitmap
import android.net.Uri
import android.os.Bundle
import android.os.SystemClock
import android.view.KeyEvent
import android.view.MotionEvent
import android.view.PixelCopy
import android.view.SurfaceView
import android.view.View
import android.widget.Button
import android.widget.FrameLayout
import android.widget.RadioButton
import android.widget.TextView
import androidx.annotation.OptIn
import androidx.core.graphics.Insets
import androidx.core.graphics.createBitmap
import androidx.core.graphics.get
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import androidx.core.view.isVisible
import androidx.core.view.updateLayoutParams
import androidx.media3.common.AudioAttributes
import androidx.media3.common.C
import androidx.media3.common.Format
import androidx.media3.common.MediaItem
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.common.TrackSelectionOverride
import androidx.media3.common.Tracks
import androidx.media3.common.VideoSize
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
import io.github.trafgals.dmid.core.Backdrop
import io.github.trafgals.dmid.core.Chooser
import io.github.trafgals.dmid.core.FullScreen
import io.github.trafgals.dmid.core.Line
import io.github.trafgals.dmid.core.Link
import io.github.trafgals.dmid.core.NntpException
import io.github.trafgals.dmid.core.Reader
import io.github.trafgals.dmid.core.Version
import io.github.trafgals.dmid.core.VersionList
import java.io.IOException
import java.util.Locale
import kotlin.concurrent.thread
import kotlin.math.abs
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt

/** Plays a film or sound: at the top of a page that says what it is, or on the whole screen. */
@OptIn(UnstableApi::class)
class PlayerActivity : Screen() {
	private lateinit var link: Link
	private lateinit var root: View
	private lateinit var screen: View
	private lateinit var page: View
	private lateinit var below: View
	private lateinit var view: PlayerView
	private lateinit var quality: Button
	private lateinit var backdrop: BackdropView
	private lateinit var stripView: RecyclerView
	private lateinit var controls: Controls
	private lateinit var full: FullScreen
	private val turning by lazy { Turning(this) { full.held(it) } }
	private var room = Insets.NONE
	/** How much wider the film is than high. */
	private var shape = 16f / 9
	private var colours = Backdrop.PLAIN

	private var player: ExoPlayer? = null
	// Other threads look at these to see whether their work is still needed.
	@Volatile private var use: Line.Use? = null
	@Volatile private var reader: Reader? = null
	@Volatile private var tried: Pair<Version, Reader>? = null // keeps what a try fetched
	private var strip: Strip? = null
	private var paused = false
	private var speed = 1f
	/** The film goes on by itself when the phone has another network, or stays paused if it was. */
	private val comeback by lazy { app.networks.Comeback() }

	// What there is to play. Kept while the app is in the background.
	private var looked = false
	private var list: VersionList? = null
	private var chooser: Chooser? = null
	private var playing: Version? = null

	override fun onCreate(state: Bundle?) {
		super.onCreate(state)
		link = Link.parse(intent.getStringExtra(LINK)!!)
		paused = state?.getBoolean("paused") ?: false
		setContentView(R.layout.player)
		root = findViewById(R.id.root)
		screen = findViewById(R.id.screen)
		page = findViewById(R.id.page)
		below = findViewById(R.id.below)
		view = findViewById(R.id.view)
		quality = findViewById(R.id.quality)
		backdrop = findViewById(R.id.backdrop)
		stripView = Strip.make(findViewById(R.id.strip_below))
		full = FullScreen(turning, { shape > 1 }) { arrange() }
		controls = Controls(this, { full.toggle() }) { strip?.mark(it) }
		quality.setOnClickListener { showQualities() }
		findViewById<View>(R.id.menu).setOnClickListener { showMenu() }
		findViewById<View>(R.id.back).setOnClickListener { if(full.on) full.leave() else finish() }
		findViewById<View>(R.id.share).setOnClickListener { share(link) }
		findViewById<View>(R.id.download).setOnClickListener { downloadOrShow(link, store.title(link)) }
		findViewById<View>(R.id.server).setOnClickListener {
			settings(link)
			finish()
		}
		val title = store.title(link).ifEmpty { getString(R.string.untitled) }
		findViewById<TextView>(R.id.title).text = title
		findViewById<TextView>(R.id.caption).text = title
		setTitle(title)
		showFilm(!Files.typeOf(link.name).startsWith("audio/"))
		showDetails(intent.getStringArrayExtra(DETAILS).orEmpty().toList().chunked(2))
		edgeToEdge { room, _ ->
			this.room = room
			arrange()
		}
		root.addOnLayoutChangeListener { _, l, t, r, b, ol, ot, or, ob -> if(r - l != or - ol || b - t != ob - ot) root.post { arrange() } }
		root.requestFocus()
	}

	override fun onSaveInstanceState(state: Bundle) {
		super.onSaveInstanceState(state)
		state.putBoolean("paused", paused)
	}

	// --- Where things are ---

	override fun onConfigurationChanged(now: Configuration) {
		super.onConfigurationChanged(now)
		full.decide()
		arrange()
	}

	/** Sound has nothing to show. Then the colours of the page are nicer than a black box. */
	private fun showFilm(there: Boolean) {
		view.isVisible = there
		findViewById<View>(R.id.full).isVisible = there
	}

	private fun arrange() {
		val wide = root.width; val high = root.height; val on = full.on
		if(wide == 0) return
		page.isVisible = !on
		// The film is as wide as the phone, unless there would be nothing left for the page below it.
		val tall = max(min((wide / shape).roundToInt(), (high * .62f).toInt()), min(dp(200), high / 2))
		screen.updateLayoutParams<FrameLayout.LayoutParams> {
			height = if(on) FrameLayout.LayoutParams.MATCH_PARENT else tall
			topMargin = if(on) 0 else room.top
		}
		below.updateLayoutParams<FrameLayout.LayoutParams> { topMargin = room.top + tall }
		val side = max(0, (wide - dp(820)) / 2)
		below.setPadding(max(room.left, side), 0, max(room.right, side), room.bottom)
		val edge = dp(if(on) 14 else 8)
		findViewById<View>(R.id.controls).setPadding(room.left + edge, (if(on) room.top else 0) + edge, room.right + edge, (if(on) room.bottom else 0) + edge)
		findViewById<View>(R.id.captions).isVisible = on
		findViewById<View>(R.id.full).run {
			contentDescription = getString(if(on) R.string.full_leave else R.string.full)
			(this as android.widget.ImageButton).setImageResource(if(on) R.drawable.ic_small else R.drawable.ic_full)
		}
		val place = findViewById<FrameLayout>(if(on) R.id.strip_panel else R.id.strip_below)
		if(stripView.parent !== place) {
			(stripView.parent as FrameLayout).removeView(stripView)
			place.addView(stripView)
		}
		strip?.film = on
		stripView.post { strip?.center() }
		WindowCompat.getInsetsController(window, root).run {
			systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
			if(on) hide(WindowInsetsCompat.Type.systemBars()) else show(WindowInsetsCompat.Type.systemBars())
			isAppearanceLightStatusBars = !on && !dark
		}
		onBack(if(on) ({ full.leave() }) else null)
	}

	override fun dispatchTouchEvent(e: MotionEvent): Boolean {
		controls.touch(e)
		return super.dispatchTouchEvent(e)
	}
	override fun dispatchKeyEvent(event: KeyEvent): Boolean = controls.key(event) || super.dispatchKeyEvent(event)

	// --- Playing ---

	// The player holds a decoder and connections, so it only exists while it can be seen.
	override fun onStart() {
		super.onStart()
		use = app.line.take() ?: return finish()
		val memory = Runtime.getRuntime().maxMemory()
		player = ExoPlayer.Builder(this, DefaultRenderersFactory(this).setEnableDecoderFallback(true))
			.setLoadControl(DefaultLoadControl.Builder().setTargetBufferBytes(min(memory / 6, 64L shl 20).toInt())
				.setPrioritizeTimeOverSizeThresholds(false).build())
			.setAudioAttributes(AudioAttributes.DEFAULT, true)
			.setHandleAudioBecomingNoisy(true)
			.build().also {
				it.addListener(events)
				view.player = it
				it.setPlaybackSpeed(speed)
				it.playWhenReady = !paused
				controls.player = it
			}
		showProblem(null) // whatever it was, this is a new try
		turning.wake()
		begin()
		update.run()
	}

	/** Finds out what there is to play, and plays it. */
	private fun begin() {
		val use = use ?: return
		controls.busy = !looked
		addStrip()
		if(looked) return load(wanted(null), store.position(link))
		thread {
			// If the server cannot be asked, playing the original will tell the viewer why.
			val (found, sure) = try { Pair(VersionList.fetch(link, use.pool) { this.use === use }, true) } catch(e: IOException) { Pair(null, false) }
			runOnUiThread {
				if(this.use !== use) return@runOnUiThread
				looked = sure
				list = found
				chooser = Chooser(found?.all ?: listOf(Version(link, 0, 0, 0)))
				controls.busy = false
				addStrip()
				load(wanted(null), store.position(link))
			}
		}
	}

	private fun wanted(current: Version?): Version =
		chooser!!.wanted(SystemClock.elapsedRealtime(), current, player!!.currentPosition, use!!.pool.speed, app.metered)

	private fun load(version: Version, position: Long) {
		val use = use ?: return; val player = player ?: return
		val before = reader
		val kept = tried?.takeIf { it.first === version }?.second
		val reader = (kept ?: newReader(version, use)).also { reader = it }
		if(kept != null) tried = null else forgetTried()
		playing = version
		events.moved()
		val source = ProgressiveMediaSource.Factory(DataSource.Factory { DmidDataSource(reader, version.link.length, comeback::begin) },
			DefaultExtractorsFactory().setConstantBitrateSeekingEnabled(true)).setLoadErrorHandlingPolicy(errorPolicy)
		player.setMediaSource(source.createMediaSource(MediaItem.fromUri(Uri.Builder().scheme("dmid").authority("video").appendPath(version.link.name).build())), position)
		player.prepare()
		if(before != null) thread { before.close() }
		showQuality()
	}

	private fun newReader(version: Version, use: Line.Use) = Reader(version.link, use.pool, Runtime.getRuntime().maxMemory() / 3)
	private fun forgetTried() {
		val reader = tried?.second ?: return
		tried = null
		thread { reader.close() }
	}

	/** Changes to another version if that is better now. */
	private fun choose() {
		val now = playing ?: return; val player = player ?: return
		val next = wanted(now)
		if(next !== now) load(next, player.currentPosition)
	}

	/** While a small version plays well, tries whether the line can carry a better one. */
	private fun tryBetter() {
		val use = use ?: return; val player = player ?: return; val now = playing ?: return
		val left = player.duration - player.currentPosition
		if(!player.isPlaying || left <= 0) return
		val better = chooser!!.worthTrying(SystemClock.elapsedRealtime(), now, player.currentPosition, player.totalBufferedDuration, left, app.metered) ?: return
		val at = player.currentPosition.toDouble() / player.duration
		forgetTried()
		val reader = newReader(better, use).also { tried = Pair(better, it) }
		thread {
			// It may be playing before this is over.
			VersionList.tryOut(better, reader, at) { this.use === use && (tried?.second === reader || this.reader === reader) }
			runOnUiThread { if(tried?.second === reader && !Chooser.carries(use.pool.speed, better)) forgetTried() }
		}
	}

	override fun onStop() {
		super.onStop()
		turning.rest()
		val player = player ?: return
		view.removeCallbacks(update)
		savePosition()
		paused = !player.playWhenReady
		comeback.forget()
		controls.player = null
		player.removeListener(events) // a slow phone can take too long to let go of it, which is nobody's concern
		view.player = null
		player.release()
		this.player = null
		forgetTried()
		val reader = reader; val strip = strip
		use?.close()
		use = null
		this.reader = null
		this.strip = null
		stripView.adapter = null
		thread { // may have to wait for others
			reader?.close()
			strip?.close()
		}
	}

	private fun savePosition() {
		val p = player ?: return
		if(p.mediaItemCount == 0) return // still looking
		// At the end, start from the beginning next time.
		store.setPosition(link, if(p.playbackState == Player.STATE_ENDED) 0 else p.currentPosition, p.duration)
	}

	private val update = object : Runnable {
		private var ticks = 0
		override fun run() {
			val p = player ?: return
			if(++ticks % 10 == 0) savePosition() // the app may be ended without notice
			events.check()
			if(playing != null && p.playWhenReady && (p.playbackState == Player.STATE_READY || p.playbackState == Player.STATE_BUFFERING)) {
				choose()
				tryBetter()
			}
			showFacts()
			strip?.mark(p.currentPosition)
			if(p.isPlaying && ticks % 2 == 0 && !full.on) takePicture(64, 36) { new ->
				// Colours that hardly change are not worth the work.
				val now = BackdropView.colours(new)
				if(now.far(colours) > .02) {
					colours = now
					backdrop.show(now)
				}
			}
			if(p.isPlaying && (ticks % 30 == 0 || (ticks > 4 && !app.posters.has(Posters.name(link))))) keepPicture()
			view.postDelayed(this, 1000)
		}
	}

	// --- Pictures of the film ---

	private fun takePicture(width: Int, height: Int, work: (Bitmap) -> Unit) {
		val surface = view.videoSurfaceView as? SurfaceView ?: return
		if(shape <= 0 || surface.width == 0 || !surface.holder.surface.isValid) return
		val picture = createBitmap(width, height)
		try {
			PixelCopy.request(surface, picture, { if(it == PixelCopy.SUCCESS && player != null) work(picture) }, app.main)
		} catch(e: IllegalArgumentException) { /* there is nothing on the screen at the moment */ }
	}
	/** For the list of what was opened before. */
	private fun keepPicture() {
		val name = Posters.name(link); val scale = min(1f, Posters.WIDTH / (Posters.HEIGHT * shape))
		takePicture(max(1, (Posters.HEIGHT * shape * scale).toInt()), max(1, (Posters.HEIGHT * scale).toInt())) { new ->
			// Films often begin with black.
			val few = IntArray(16).also { all -> all.indices.forEach { all[it] = new[(it % 4 * 2 + 1) * new.width / 8, (it / 4 * 2 + 1) * new.height / 8] } }
			if(few.any { max(it shr 16 and 255, max(it shr 8 and 255, it and 255)) > 40 }) app.work.execute { app.posters.keep(name, new) }
		}
	}

	// --- The page ---

	private fun showFacts() {
		val speed = use?.pool?.speed ?: return
		// It stays when the film does not play, or everything below would move.
		val version = playing?.takeIf { list != null }?.let(::name)
		findViewById<TextView>(R.id.facts).fill(listOfNotNull(texts.size(link.length), version?.let {
			if(speed > 0) getString(R.string.facts_playing_speed, it, mbit(speed * 8.0)) else getString(R.string.facts_playing, it)
		}).joinToString("\n"))
		val mended = reader?.repaired ?: 0; val lost = reader?.unrecoverable ?: 0
		findViewById<TextView>(R.id.repaired).fill(if(mended > 0) resources.getQuantityString(R.plurals.repaired, mended, mended) else null)
		findViewById<TextView>(R.id.lost).fill(if(lost > 0) resources.getQuantityString(R.plurals.lost, lost, lost) else null)
	}

	private fun showDetails(details: List<List<String>>) {
		val pane = findViewById<android.widget.LinearLayout>(R.id.details)
		pane.isVisible = details.isNotEmpty()
		for((name, value) in details) pane.addView(layoutInflater.inflate(R.layout.detail, pane, false).also {
			it.findViewById<TextView>(R.id.name).text = name
			it.findViewById<TextView>(R.id.value).text = value
		})
	}

	override fun changed() {
		findViewById<Button>(R.id.download).text = downloadText(link, !list?.versions.isNullOrEmpty())
		comeback.check()
		strip?.check()
	}

	// --- Quality, speed, sound and subtitles ---

	private fun name(v: Version) = when {
		v !== list?.original -> v.label ?: getString(R.string.quality_original)
		v.label == null -> getString(R.string.quality_original)
		else -> getString(R.string.quality_original_size, v.label)
	}
	private fun mbit(bits: Double) = getString(R.string.mbit, bits / 1e6)

	private fun showQuality() {
		val chooser = chooser ?: return; val playing = playing ?: return
		quality.isVisible = !list?.versions.isNullOrEmpty()
		changed()
		showFacts()
		if(list == null) return
		val text = if(chooser.choice == null) getString(R.string.quality_auto_now, name(playing)) else name(playing)
		if(!quality.text.contentEquals(text)) quality.text = text
		quality.contentDescription = getString(R.string.quality) + ": " + text
	}
	private fun showQualities() {
		val list = list ?: return; val chooser = chooser ?: return; val speed = use?.pool?.speed ?: 0
		val sheet = sheet(getString(R.string.quality), if(speed > 0) getString(R.string.quality_speed, mbit(speed * 8.0)) else null)
		fun row(text: String, note: String?, version: Version?) = sheet.row(text, note = note, checked = chooser.choice === version) {
			chooser.choice = version
			showProblem(null)
			choose()
			showQuality()
		}
		row(getString(R.string.quality_auto), getString(if(app.metered) R.string.quality_auto_metered else R.string.quality_auto_text), null)
		for(v in list.all) row(name(v), if(v.bitrate > 0) mbit(v.bitrate.toDouble()) else null, v)
		sheet.show()
	}

	private fun showMenu() {
		val player = player ?: return
		val sheet = sheet(getString(R.string.speed)).with(R.layout.speeds) { view ->
			for((id, times) in SPEEDS) view.findViewById<RadioButton>(id).run {
				isChecked = times == speed
				setOnClickListener {
					speed = times
					this@PlayerActivity.player?.setPlaybackSpeed(times)
				}
			}
		}
		fun tracks(type: Int) = player.currentTracks.groups.filter { it.type == type }.flatMap { g -> (0 until g.length).filter(g::isTrackSupported).map { Pair(g, it) } }
		val sounds = tracks(C.TRACK_TYPE_AUDIO); val subtitles = tracks(C.TRACK_TYPE_TEXT)
		fun choose(type: Int, track: Pair<Tracks.Group, Int>?) {
			player.trackSelectionParameters = player.trackSelectionParameters.buildUpon().clearOverridesOfType(type).setTrackTypeDisabled(type, track == null)
				.apply { if(track != null) addOverride(TrackSelectionOverride(track.first.mediaTrackGroup, track.second)) }.build()
		}
		if(sounds.size > 1) {
			sheet.heading(getString(R.string.sound))
			sounds.forEachIndexed { i, s -> sheet.row(describe(s, i), checked = s.first.isTrackSelected(s.second)) { choose(C.TRACK_TYPE_AUDIO, s) } }
		}
		if(subtitles.isNotEmpty()) {
			sheet.heading(getString(R.string.subtitles))
			sheet.row(getString(R.string.off), checked = subtitles.none { it.first.isTrackSelected(it.second) }) { choose(C.TRACK_TYPE_TEXT, null) }
			subtitles.forEachIndexed { i, s -> sheet.row(describe(s, i), checked = s.first.isTrackSelected(s.second)) { choose(C.TRACK_TYPE_TEXT, s) } }
		}
		sheet.show()
	}
	private fun describe(track: Pair<Tracks.Group, Int>, i: Int): String {
		val f = track.first.getTrackFormat(track.second)
		val language = f.language?.takeIf { it != C.LANGUAGE_UNDETERMINED }?.let { Locale.forLanguageTag(it).displayLanguage }
		return listOfNotNull(language, f.label?.let(io.github.trafgals.dmid.core.Library::oneLine)).filter { it.isNotBlank() }.distinct().joinToString(", ").ifEmpty { getString(R.string.track, i + 1) }
	}

	// --- What happens while it plays ---

	// Trying a wrong password again and again can lock an account.
	private val errorPolicy = object : DefaultLoadErrorHandlingPolicy() {
		override fun getRetryDelayMsFor(info: LoadErrorHandlingPolicy.LoadErrorInfo) =
			if((info.exception as? NntpException)?.kind == NntpException.Kind.AUTH) C.TIME_UNSET else super.getRetryDelayMsFor(info)
	}

	private val events = object : Player.Listener {
		private var failedAt = Long.MIN_VALUE / 2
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
			controls.update()
			val p = player ?: return; val now = SystemClock.elapsedRealtime()
			if(state == Player.STATE_ENDED) controls.show()
			if(state == Player.STATE_READY) {
				if(waitingSince == 0L) movedAt = max(movedAt, now - 2000)
				strip?.load() // not before: on a slow line the video needs all there is
			}
			waitingSince = 0
			if(state != Player.STATE_BUFFERING || !p.playWhenReady || now - movedAt < 3000) return
			waitingSince = now
			chooser?.stalled(now, playing ?: return)
		}

		override fun onPlayWhenReadyChanged(playWhenReady: Boolean, reason: Int) {
			controls.show()
			controls.update()
		}

		override fun onPositionDiscontinuity(old: Player.PositionInfo, new: Player.PositionInfo, reason: Int) {
			if(reason == Player.DISCONTINUITY_REASON_SEEK) moved()
			controls.update()
		}

		override fun onVideoSizeChanged(size: VideoSize) {
			if(size.width == 0 || size.height == 0) return
			val new = size.width * size.pixelWidthHeightRatio / size.height
			if(abs(new - shape) < .01) return
			shape = new
			arrange()
		}

		override fun onIsPlayingChanged(isPlaying: Boolean) {
			view.keepScreenOn = isPlaying
			if(isPlaying) showProblem(null)
		}

		override fun onTracksChanged(tracks: Tracks) {
			val video = tracks.groups.firstOrNull { it.type == C.TRACK_TYPE_VIDEO }
			val unseen = if(tracks.isTypeSupported(C.TRACK_TYPE_VIDEO, true)) null else video?.getTrackFormat(0)?.let(::describe)
			controls.stay = !tracks.isEmpty && (video == null || unseen != null)
			if(!tracks.isEmpty) showFilm(video != null)
			// Without a word, it would just stay black. The sound plays, so this must not lie over the buttons.
			val text = if(unseen == null || playOther(unseen)) null else getString(R.string.no_picture, unseen)
			for(id in listOf(R.id.unseen, R.id.unseen_film)) findViewById<TextView>(id).fill(text)
		}

		override fun onPlayerError(error: PlaybackException) {
			val causes = generateSequence(error as Throwable) { it.cause }
			// Its message is meant for the viewer and names the server; what lies below it does not.
			val cause = causes.firstOrNull { it is NntpException } ?: causes.lastOrNull { it is IOException }
			val format = (error as? ExoPlaybackException)?.rendererFormat
			val anew = {
				use?.pool?.retry()
				if(looked) player?.prepare() else begin()
				Unit
			}
			val again = {
				player?.play()
				anew()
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
				else -> {
					showProblem(cause?.message ?: getString(R.string.error_other, error.errorCodeName), again, server = cause is NntpException)
					if(cause is NntpException) comeback.plan {
						showProblem(null)
						anew()
					}
				}
			}
		}
	}

	/** The small versions are in a format that every phone knows. Returns false if there is none. */
	private fun playOther(what: String): Boolean {
		val now = playing ?: return false; val chooser = chooser ?: return false
		val chosen = chooser.choice != null
		if(!chooser.cannotPlay(now)) return false
		val next = wanted(null)
		if(chosen) say(getString(R.string.instead, what, name(next)))
		view.post { if(playing === now) load(next, player?.currentPosition ?: 0) } // not from within the player's own report
		return true
	}

	private fun addStrip() {
		val stills = list?.stills ?: return; val use = use ?: return
		if(strip != null) return
		strip = Strip(stripView, stills, use.pool, app.networks) { at ->
			player?.run { seekTo(at); play() }
			controls.show()
		}.also { it.film = full.on }
		stripView.isVisible = true
	}

	private fun describe(f: Format?): String {
		if(f == null) return "?"
		val kind = f.sampleMimeType?.substringAfter('/') ?: "?"
		return if(f.width > 0) "$kind, ${f.width} × ${f.height}" else kind
	}

	/** Why the player has stopped, and what can be done about it. */
	private fun showProblem(text: String?, action: () -> Unit = {}, label: Int = R.string.try_again, server: Boolean = false) {
		comeback.forget()
		val none = text == null
		if(controls.enabled != none) controls.enabled = none
		findViewById<View>(R.id.problem).isVisible = !none
		findViewById<TextView>(R.id.message).text = text
		findViewById<View>(R.id.server).isVisible = server
		findViewById<Button>(R.id.action).run {
			setText(label)
			setOnClickListener {
				showProblem(null)
				action()
			}
		}
	}

	private companion object {
		val SPEEDS = mapOf(R.id.speed_half to .5f, R.id.speed_1 to 1f, R.id.speed_quarter to 1.25f, R.id.speed_more to 1.5f, R.id.speed_2 to 2f)
	}
}
