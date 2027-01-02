package io.github.trafgals.dmid

import android.content.res.Configuration
import android.graphics.Bitmap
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
import androidx.media3.common.MimeTypes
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
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory
import androidx.media3.extractor.DefaultExtractorsFactory
import androidx.media3.ui.PlayerView
import androidx.recyclerview.widget.RecyclerView
import io.github.trafgals.dmid.core.Backdrop
import io.github.trafgals.dmid.core.Chooser
import io.github.trafgals.dmid.core.FullScreen
import io.github.trafgals.dmid.core.Languages
import io.github.trafgals.dmid.core.Library
import io.github.trafgals.dmid.core.LibraryFile
import io.github.trafgals.dmid.core.LibraryLink
import io.github.trafgals.dmid.core.Line
import io.github.trafgals.dmid.core.Link
import io.github.trafgals.dmid.core.LostDataException
import io.github.trafgals.dmid.core.NntpException
import io.github.trafgals.dmid.core.Opened
import io.github.trafgals.dmid.core.Reader
import io.github.trafgals.dmid.core.Spoken
import io.github.trafgals.dmid.core.Subtitles
import io.github.trafgals.dmid.core.Version
import io.github.trafgals.dmid.core.VersionList
import java.io.IOException
import java.util.concurrent.CancellationException
import java.util.concurrent.ConcurrentHashMap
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
	/** The library that the film is from, and what is in it, as soon as that is known. */
	private var from: LibraryLink? = null
	private var library: Library? = null
	/** The number of the subtitles that are shown, -1 for none, or null as long as nobody knows what there is. */
	private var reading: Int? = null
	private val texted = ConcurrentHashMap<Subtitles, String>() // what was fetched of them

	override fun onCreate(state: Bundle?) {
		super.onCreate(state)
		// It may have gone on to another film since it was opened.
		state?.getBundle("film")?.let(intent::putExtras)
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
		findViewById<View>(R.id.next).setOnClickListener { goNext() }
		findViewById<View>(R.id.after_yes).setOnClickListener { goNext() }
		findViewById<View>(R.id.after_no).setOnClickListener { offer(null) }
		findViewById<View>(R.id.back).setOnClickListener { if(full.on) full.leave() else finish() }
		findViewById<View>(R.id.share).setOnClickListener { share(link) }
		findViewById<View>(R.id.tv_send).setOnClickListener { sendToTv(Opened(link, store.title(link), from?.short, library?.find(link.id)?.cover)) }
		findViewById<View>(R.id.download).setOnClickListener { downloadOrShow(link, store.title(link)) }
		findViewById<View>(R.id.server).setOnClickListener {
			settings(link)
			finish()
		}
		setUp()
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
		state.putBundle("film", intent.extras)
	}

	/** What the page says of the film that somebody wants. */
	private fun setUp() {
		link = Link.recall(intent.getStringExtra(LINK)!!) as Link
		from = intent.getStringExtra(FROM)?.let(Link::recall) as? LibraryLink
		library = app.library?.takeIf { it.first == from?.id }?.second
		val title = store.title(link).ifEmpty { getString(R.string.untitled) }
		findViewById<TextView>(R.id.title).text = title
		findViewById<TextView>(R.id.caption).text = title
		setTitle(title)
		findViewById<View>(R.id.share).isVisible = !link.shared
		findViewById<View>(R.id.tv_send).isVisible = forTv(link)
		showFilm(!Files.typeOf(link.name).startsWith("audio/"))
		showDetails(intent.getStringArrayExtra(DETAILS).orEmpty().toList().chunked(2))
		showNext()
	}

	// --- What comes after it ---

	private fun showNext() {
		val next = app.after(link, library)
		findViewById<View>(R.id.next).run {
			isVisible = next != null
			contentDescription = next?.let { getString(R.string.next_is, texts.name(it)) }
		}
	}
	/** The library, if the film was not opened from there. Without it, only what comes next is not known. */
	private fun findLibrary(use: Line.Use) {
		val from = from ?: return; val known = store.revision(from); val link = link; val library = library
		if(library?.find(link.id) != null) return
		intent.getStringExtra(FOLDER)?.let { return readOn(use, from, it) }
		thread {
			val found = try { Library.fetch(from, use.pool, known, library) { this.use === use }.around(link, use.pool) { this.use === use } } catch(e: IOException) { null } catch(e: CancellationException) { null } ?: return@thread
			runOnUiThread {
				if(this.from !== from) return@runOnUiThread
				app.library = Pair(from.id, found)
				this.library = found
				showNext()
				savePosition(false)
			}
		}
	}
	/** In a very long folder, what comes next may not have been read yet. */
	private fun readOn(use: Line.Use, from: LibraryLink, folder: String) {
		val beside = app.beside; val link = link; val known = beside.folderOf(link) != null
		if(known && (beside.next == null || beside.after(link) != null)) return
		thread {
			val wanted = { this.use === use }
			val more = try { if(known) beside.further(20_000, use.pool, wanted) else app.around(link, folder, from, use.pool, wanted) } catch(e: IOException) { null } catch(e: CancellationException) { null } ?: return@thread
			runOnUiThread {
				if(app.beside !== beside) return@runOnUiThread
				app.beside = more
				if(this.link === link) showNext()
			}
		}
	}
	private fun goNext() {
		val next = app.after(link, library) ?: return
		offer(null)
		if(next.sound) { // that has a screen of its own
			open(next.link, next.title, texts.said(next), from, app.beside)
			return finish()
		}
		rest()
		opened(next.link, next.title)
		intent.putExtra(LINK, next.link.canonical()).putExtra(DETAILS, flat(texts.said(next))).putExtra(FOLDER, app.beside.folderOf(next.link))
		looked = false
		list = null
		chooser = null
		playing = null
		reading = null
		texted.clear()
		paused = false
		stripView.isVisible = false
		quality.isVisible = false
		setUp()
		wake()
	}

	private var left = 0 // seconds until the next one begins
	private val count = object : Runnable {
		override fun run() {
			if(left == 0) return goNext()
			findViewById<TextView>(R.id.after_time).text = getString(R.string.next_in, left--)
			view.postDelayed(this, 1000)
		}
	}
	/** After an episode the next one begins by itself, unless somebody does not want that. */
	private fun offer(next: LibraryFile?) {
		val after = findViewById<View>(R.id.after)
		view.removeCallbacks(count)
		if(next == null && !after.isVisible) return
		after.isVisible = next != null
		controls.enabled = next == null
		arrange()
		if(next == null) return
		findViewById<TextView>(R.id.after_title).text = texts.name(next)
		findViewById<View>(R.id.after_yes).requestFocus()
		left = 10
		count.run()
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
		onBack(if(findViewById<View>(R.id.after).isVisible) ({ offer(null) }) else if(on) ({ full.leave() }) else null)
	}

	override fun dispatchTouchEvent(e: MotionEvent): Boolean {
		controls.touch(e)
		return super.dispatchTouchEvent(e)
	}
	override fun dispatchKeyEvent(event: KeyEvent): Boolean {
		if(event.keyCode == KeyEvent.KEYCODE_MEDIA_NEXT || event.keyCode == KeyEvent.KEYCODE_N) {
			if(event.action == KeyEvent.ACTION_DOWN && event.repeatCount == 0) goNext()
			return true
		}
		return controls.key(event) || super.dispatchKeyEvent(event)
	}

	// --- Playing ---

	// The player holds a decoder and connections, so it only exists while it can be seen.
	override fun onStart() {
		super.onStart()
		wake()
	}
	private fun wake() {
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
				// Until it is known which ones somebody wants. See applyTracks.
				it.trackSelectionParameters = it.trackSelectionParameters.buildUpon().setTrackTypeDisabled(C.TRACK_TYPE_TEXT, true).build()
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
		if(looked) {
			load(wanted(null), app.position(link))
			return findLibrary(use)
		}
		val link = link
		thread {
			// If the server cannot be asked, playing the original will tell the viewer why.
			val (found, sure) = try { Pair(if(link.shared) null else VersionList.fetch(link, use.pool) { this.use === use }, true) } catch(e: IOException) { Pair(null, false) }
			runOnUiThread {
				if(this.use !== use) return@runOnUiThread
				looked = sure
				list = found
				chooser = Chooser(found?.all ?: listOf(Version(link, 0, 0, 0))).also { if(found != null) it.sound = Languages.wanted(found.sounds.map { s -> s.language }, listOf(), store.sound, null).first }
				controls.busy = false
				addStrip()
				load(wanted(null), app.position(link))
				findLibrary(use)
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
		val texts = list?.subtitles.orEmpty()
		val source = DefaultMediaSourceFactory(DataSource.Factory { FilmSource(DmidDataSource(comeback::begin) { reader }) { fetch(texts[it], use) } },
			DefaultExtractorsFactory().setConstantBitrateSeekingEnabled(true)).setLoadErrorHandlingPolicy(ErrorPolicy())
		// The type says that this is a file, whatever its name looks like.
		player.setMediaSource(source.createMediaSource(MediaItem.Builder().setUri(FilmSource.film(version.link.name)).setMimeType("video/any").setSubtitleConfigurations(texts.indices.map {
			MediaItem.SubtitleConfiguration.Builder(FilmSource.subtitles(it)).setMimeType(MimeTypes.TEXT_VTT).build()
		}).build()), position)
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

	/** The text of subtitles, when the player wants them. Not on the main thread. */
	private fun fetch(subtitles: Subtitles, use: Line.Use): String = texted[subtitles] ?: run {
		comeback.begin()
		try { subtitles.fetch(use.pool) { this.use === use } } catch(e: LostDataException) {
			runOnUiThread { if(this.use === use) say(getString(R.string.subtitles_unreadable)) }
			Subtitles.NONE
		}
	}.also { texted[subtitles] = it }

	override fun onStop() {
		super.onStop()
		turning.rest()
		offer(null)
		rest()
	}
	/** Lets go of everything that a film needs to play. */
	private fun rest() {
		val player = player ?: return
		view.removeCallbacks(update)
		savePosition(true)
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

	/** [over]: whether they have stopped watching, for now. */
	private fun savePosition(over: Boolean) {
		val p = player ?: return
		if(p.mediaItemCount == 0) return // still looking
		val ended = p.playbackState == Player.STATE_ENDED; val from = from?.short; val library = library
		if(p.duration > 0) {
			val entry = app.keeper.watched(Opened(link, store.title(link), from, library?.find(link.id)?.cover), (if(ended) p.duration else p.currentPosition) / 1000.0, p.duration / 1000.0, over)
			if(entry?.done == true) library?.after(link.id)?.let { app.keeper.upNext(Opened(it.link, it.title, from, it.cover)) }
		}
		// At the end, start from the beginning next time. After the other, which this one has to be as new as: see App.position.
		if(!link.shared) store.setPosition(link, if(ended) 0 else p.currentPosition, p.duration)
	}

	private val update = object : Runnable {
		private var ticks = 0
		override fun run() {
			val p = player ?: return
			if(++ticks % 10 == 0) savePosition(!p.playWhenReady) // the app may be ended without notice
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
		pane.removeAllViews()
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
		val chooser = chooser; val sounds = sounds(player.currentTracks); val subtitles = subtitles(player.currentTracks)
		if(chooser != null && sounds.count { it.there } > 1) {
			sheet.heading(getString(R.string.sound))
			sounds.forEachIndexed { i, s ->
				if(s.there) sheet.row(texts.name(s.what, false, i, true), checked = i == chooser.sound) {
					store.sound = s.what.language
					chooser.sound = i
					choose()
					applyTracks()
				}
			}
		}
		if(subtitles.any { it.there }) {
			sheet.heading(getString(R.string.subtitles))
			fun choose(i: Int) {
				store.subtitles = if(i < 0) "" else subtitles[i].what.language
				reading = i
				applyTracks()
			}
			sheet.row(getString(R.string.off), checked = (reading ?: -1) < 0) { choose(-1) }
			subtitles.forEachIndexed { i, s -> if(s.there) sheet.row(texts.name(s.what, s.forced, i, false), checked = i == reading) { choose(i) } }
		}
		sheet.show()
	}

	/** A sound track or subtitles. [track] is where the player has it, or null if this version of the film does not. */
	private class Part(val what: Spoken, val forced: Boolean, val track: Pair<Tracks.Group, Int>?) {
		/** Whether it can be chosen. Another version may have what this one does not. */
		val there get() = track == null || track.first.isTrackSupported(track.second)
	}
	private fun parts(tracks: Tracks, type: Int): List<Part> = tracks.groups.filter { it.type == type }.flatMap { g -> (0 until g.length).map { i ->
		val f = g.getTrackFormat(i)
		Part(Spoken(f.language?.takeIf { it != C.LANGUAGE_UNDETERMINED }.orEmpty(), Library.oneLine(f.label.orEmpty())), f.selectionFlags and C.SELECTION_FLAG_FORCED != 0, Pair(g, i))
	} }
	/** The list of versions knows better what the tracks are, and which ones other versions have. */
	private fun sounds(tracks: Tracks): List<Part> {
		val there = parts(tracks, C.TRACK_TYPE_AUDIO); val known = list?.sounds.orEmpty()
		return if(known.isEmpty()) there else known.mapIndexed { i, what -> Part(what, false, there.getOrNull(i)?.track) }
	}
	/** What was made for all versions takes the place of what only this one has. Except for pictures, of which nothing else can be made. */
	private fun subtitles(tracks: Tracks): List<Part> {
		val all = parts(tracks, C.TRACK_TYPE_TEXT); val list = list?.subtitles.orEmpty()
		// The player numbers what it plays together: first the film, then the others.
		fun source(p: Part) = if(list.isEmpty()) 0 else p.track!!.first.getTrackFormat(p.track.second).id.orEmpty().substringBefore(':').toIntOrNull() ?: 0
		val own = all.filter { source(it) == 0 && (list.isEmpty() || it.track!!.first.getTrackFormat(it.track.second).run { sampleMimeType in PICTURES || codecs in PICTURES }) }
		return list.mapIndexed { i, s -> Part(s.what, s.forced, all.firstOrNull { source(it) == i + 1 }?.track) } + own
	}

	/** Tells the player what somebody wants to hear and read. At first, that goes by what they have chosen in other films. */
	private fun applyTracks() {
		val player = player ?: return; val chooser = chooser ?: return; val tracks = player.currentTracks
		if(tracks.isEmpty) return
		val sounds = sounds(tracks); val subtitles = subtitles(tracks)
		if(reading == null) Languages.wanted(sounds.map { it.what.language }, subtitles.map { Pair(it.what.language, it.forced) }, store.sound, store.subtitles).let { (hears, reads) ->
			chooser.sound = hears
			reading = reads
		}
		val sound = sounds.takeIf { it.size > 1 }?.getOrNull(chooser.sound)?.takeIf { it.there }?.track; val text = subtitles.getOrNull(reading!!)?.takeIf { it.there }?.track
		val now = player.trackSelectionParameters
		val new = now.buildUpon().clearOverrides().setTrackTypeDisabled(C.TRACK_TYPE_TEXT, text == null).apply {
			for(track in listOfNotNull(sound, text)) addOverride(TrackSelectionOverride(track.first.mediaTrackGroup, track.second))
		}.build()
		if(new != now) player.trackSelectionParameters = new
	}

	// --- What happens while it plays ---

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
			if(state == Player.STATE_ENDED) {
				controls.show()
				savePosition(true)
				library?.after(link.id)?.let(::offer)
			}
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
			if(!playWhenReady) savePosition(true)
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
			applyTracks()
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
		/** Subtitles that are pictures. */
		val PICTURES = setOf(MimeTypes.APPLICATION_PGS, MimeTypes.APPLICATION_VOBSUB, MimeTypes.APPLICATION_DVBSUBS)
	}
}
