package io.github.trafgals.dmid

import android.graphics.Bitmap
import android.os.Bundle
import android.view.KeyEvent
import android.view.View
import android.view.ViewGroup
import android.widget.Button
import android.widget.ImageButton
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.RadioButton
import android.widget.TextView
import androidx.annotation.OptIn
import androidx.core.graphics.Insets
import androidx.core.view.isVisible
import androidx.core.view.updateLayoutParams
import androidx.media3.common.MediaMetadata
import androidx.media3.common.Player
import androidx.media3.common.util.UnstableApi
import androidx.media3.common.util.Util
import androidx.media3.ui.TimeBar
import androidx.recyclerview.widget.RecyclerView
import io.github.trafgals.dmid.core.Library
import io.github.trafgals.dmid.core.LibraryLink
import io.github.trafgals.dmid.core.Link
import io.github.trafgals.dmid.core.Opened
import kotlin.math.min

/** Shows what [Music] plays, and what else is in its album. Whoever leaves this screen still hears it. */
@OptIn(UnstableApi::class)
class MusicActivity : Screen() {
	private val music get() = app.music
	private lateinit var backdrop: BackdropView
	private lateinit var list: RecyclerView
	private lateinit var items: Items
	/** The part above the list, as long as it is there. */
	private var head: View? = null
	private var moving = false // a finger is on the line
	/** The picture of the song, or null if it has none, and what it was made from. */
	private var picture: Bitmap? = null
	private var pictured: MediaMetadata? = null
	private val comeback by lazy { app.networks.Comeback() }
	/** What was played last, its library and the folder there: if it was paused for long, the phone ends the player. */
	private var last: Triple<Song, LibraryLink?, String?>? = null

	override fun onCreate(state: Bundle?) {
		super.onCreate(state)
		setContentView(R.layout.music)
		backdrop = findViewById(R.id.backdrop)
		list = findViewById(R.id.songs)
		list.itemAnimator = null
		items = Items(list)
		findViewById<View>(R.id.back).setOnClickListener { finish() }
		findViewById<View>(R.id.menu).setOnClickListener { showSpeeds() }
		// Without a link, it is about what plays already.
		val link = (if(state == null) intent.getStringExtra(LINK) else state.getString("song"))?.let(Link::recall) as? Link
		if(link != null && (state == null || music.player == null)) music.play(link, store.title(link), (if(state == null) intent.getStringExtra(FROM) else state.getString("from"))?.let(Link::recall) as? LibraryLink,
			if(state == null) intent.getStringExtra(FOLDER) else state.getString("folder"), begin = state == null)
		if(music.player == null) return finish()
		edgeToEdge { room, _ -> arrange(room) }
		list.addOnLayoutChangeListener { _, l, _, r, _, ol, _, or, _ -> if(r - l != or - ol) list.post(::changed) }
	}
	override fun onSaveInstanceState(state: Bundle) {
		super.onSaveInstanceState(state)
		state.putString("song", music.now?.link?.canonical())
		state.putString("from", music.from?.canonical())
		state.putString("folder", music.inside)
	}
	private fun arrange(room: Insets) {
		val (left, right) = placeBar(findViewById(R.id.bar), room, WIDEST)
		list.setPadding(left - dp(5), room.top + dp(74), right - dp(5), room.bottom + dp(16))
	}

	override fun onStart() {
		if(music.player == null) last?.let { (song, from, inside) -> music.play(song.link, song.title, from, inside, begin = false) }
		super.onStart()
		update.run()
	}
	override fun onStop() {
		super.onStop()
		list.removeCallbacks(update)
	}

	override fun changed() {
		val player = music.player; val now = music.now
		if(player == null || now == null) return
		last = Triple(now, music.from, music.inside)
		val about = player.mediaMetadata; val songs = music.songs; val album = now.file?.series
		val files = songs.mapNotNull { it.file }; val by = if(album != null) Library.artist(files) else null
		val name = album ?: music.from?.let(store::title)?.ifEmpty { null } ?: getString(R.string.music)
		title = name
		findViewById<TextView>(R.id.name).text = name
		if(about.artworkUri != pictured?.artworkUri || !about.artworkData.contentEquals(pictured?.artworkData)) findPicture(about)
		comeback.check()
		// What a file says about itself, if no library does. It can be anything.
		fun said(text: CharSequence?) = text?.toString()?.let(Library::oneLine)?.take(200)?.ifEmpty { null }
		val artist = now.file?.artist ?: said(about.artist)
		val line = listOfNotNull(artist, now.file?.number ?: if(now.file == null) said(about.albumTitle) else null).joinToString(Texts.DOT)
		val details = now.file?.let(texts::said).orEmpty(); val problem = music.problem; val download = downloadText(now.link); val wide = list.width - list.paddingLeft - list.paddingRight > dp(600)
		items.all = listOf(Item(R.layout.music_head, "head", listOf(now.link.id, now.title, line, problem, download, picture, wide, player.hasNextMediaItem(), details), true) { v ->
			head = v
			fill(v, now, line, details, problem, download, wide)
			show(v)
		}) + if(songs.size < 2) listOf() else songs.flatMapIndexed { i, s ->
			val disc = s.file?.season?.takeIf { album != null && it != songs.getOrNull(i - 1)?.file?.season }
			val long = texts.time((s.file?.duration ?: 0) * 1000) ?: texts.time(store.duration(s.link))
			listOfNotNull(disc?.let { Item(R.layout.section, "disc $it $i", null, true) { v -> (v as TextView).text = getString(R.string.disc, it) } },
				Item(R.layout.song, s.link.id, Triple(i == player.currentMediaItemIndex, long, s.title), true) { v ->
					fillSong(v, if(album != null) s.file?.episode else i + 1, s.title, s.file?.artist?.takeIf { it != by }, long, s.link, null) {
						if(i == music.player?.currentMediaItemIndex) toggle() else music.player?.run {
							seekToDefaultPosition(i)
							if(music.problem != null) music.again() else play()
						}
					}
				})
		}
		head?.let(::show)
	}

	private fun fill(v: View, now: Song, line: String, details: List<Pair<String, String>>, problem: Music.Problem?, download: String, wide: Boolean) {
		fun <T : View> part(id: Int): T = v.findViewById(id)
		if(v.tag == null) wire(v)
		part<View>(R.id.problem).isVisible = problem != null
		part<TextView>(R.id.message).fill(problem?.text)
		part<View>(R.id.server).isVisible = problem?.server == true
		part<TextView>(R.id.title).text = now.title
		part<TextView>(R.id.by).fill(line.ifEmpty { null })
		part<ImageView>(R.id.cover).setImageBitmap(picture)
		part<View>(R.id.kind).isVisible = picture == null
		val room = list.width - list.paddingLeft - list.paddingRight
		part<LinearLayout>(R.id.about).orientation = if(wide) LinearLayout.HORIZONTAL else LinearLayout.VERTICAL
		// Next to it or below it there is always room for the buttons.
		val side = min(if(wide) room * 2 / 5 else room - dp(28), list.height * (if(wide) 7 else 5) / 10)
		part<Frame>(R.id.frame).run {
			square = true
			updateLayoutParams<LinearLayout.LayoutParams> { width = side }
		}
		part<View>(R.id.words).updateLayoutParams<LinearLayout.LayoutParams> {
			width = if(wide) 0 else ViewGroup.LayoutParams.MATCH_PARENT
			weight = if(wide) 1f else 0f
		}
		part<Button>(R.id.download).text = download
		for(id in listOf(R.id.share, R.id.tv_send)) part<View>(id).isVisible = !now.link.shared
		val more = part<LinearLayout>(R.id.details)
		more.isVisible = details.isNotEmpty()
		more.removeAllViews()
		for((name, value) in details) more.addView(layoutInflater.inflate(R.layout.detail, more, false).also {
			it.findViewById<TextView>(R.id.name).text = name
			it.findViewById<TextView>(R.id.value).text = value
		})
	}
	/** What does not change, for a head that is new. */
	private fun wire(v: View) {
		v.tag = true
		fun on(id: Int, work: (Player) -> Unit) = v.findViewById<View>(id).setOnClickListener {
			music.player?.let(work)
			show(v)
		}
		on(R.id.play) { toggle() }
		on(R.id.previous) { it.seekToPrevious() }
		on(R.id.next) { it.seekToNextMediaItem() }
		on(R.id.back10) { jump(-Music.STEP) }
		on(R.id.on10) { jump(Music.STEP) }
		on(R.id.action) { music.again() }
		on(R.id.server) { settings(music.now?.link) }
		on(R.id.share) { music.now?.let { share(it.link) } }
		on(R.id.tv_send) { music.now?.let { sendToTv(Opened(it.link, it.title, music.from?.short, it.file?.cover)) } }
		on(R.id.download) { music.now?.let { downloadOrShow(it.link, it.title) } }
		v.findViewById<Track>(R.id.line).run {
			setKeyTimeIncrement(Music.STEP)
			addListener(object : TimeBar.OnScrubListener {
				override fun onScrubStart(bar: TimeBar, position: Long) {
					moving = true
					say(v, position)
				}
				override fun onScrubMove(bar: TimeBar, position: Long) = say(v, position)
				override fun onScrubStop(bar: TimeBar, position: Long, canceled: Boolean) {
					moving = false
					if(!canceled) music.player?.seekTo(position)
					show(v)
				}
			})
		}
	}

	/** How far it is, and what the buttons do now. */
	private fun show(v: View) {
		val p = music.player ?: return; val over = p.playbackState == Player.STATE_ENDED; val plays = p.playWhenReady && !over && music.problem == null
		v.findViewById<ImageButton>(R.id.play).run {
			val state = if(over) R.drawable.ic_again else if(plays) R.drawable.ic_pause else R.drawable.ic_play
			if(tag != state) {
				tag = state
				setImageResource(state)
				contentDescription = getString(if(plays) R.string.pause else R.string.play)
			}
		}
		v.findViewById<View>(R.id.next).run {
			isEnabled = p.hasNextMediaItem()
			alpha = if(isEnabled) 1f else .35f
		}
		v.findViewById<View>(R.id.looking).isVisible = plays && p.playbackState == Player.STATE_BUFFERING
		if(moving) return
		v.findViewById<Track>(R.id.line).run {
			setDuration(p.duration.coerceAtLeast(0))
			setBufferedPosition(p.bufferedPosition)
			setPosition(p.currentPosition)
		}
		say(v, p.currentPosition)
	}
	private fun say(v: View, position: Long) {
		val long = music.player?.duration?.takeIf { it > 0 } ?: 0
		for((id, text) in listOf(R.id.time to clock(position / 1000), R.id.length to if(long > 0) clock(long / 1000) else "")) v.findViewById<TextView>(id).run { if(!this.text.contentEquals(text)) this.text = text }
	}
	private val update = object : Runnable {
		override fun run() {
			head?.let(::show)
			list.postDelayed(this, 500)
		}
	}

	private fun findPicture(about: MediaMetadata) {
		pictured = about
		comeback.forget()
		comeback.begin()
		val coming = music.pictures.loadBitmapFromMetadata(about) ?: run {
			picture = null
			return
		}
		coming.addListener({
			if(pictured !== about) return@addListener
			val new = try { coming.get() } catch(e: Exception) { null } // it is only a picture
			picture = new
			if(new != null) {
				backdrop.show(new)
				music.now?.link?.let { link -> if(!app.posters.has(Posters.name(link))) app.work.execute { app.posters.keep(Posters.name(link), new) } }
			} else comeback.plan { if(pictured === about) findPicture(about) }
			if(!isFinishing && !isDestroyed) changed()
		}, { app.main.post(it) })
	}
	

	private fun toggle() { if(music.problem != null) music.again() else Util.handlePlayPauseButtonAction(music.player) }
	private fun jump(by: Long) { music.player?.run { seekTo((currentPosition + by).coerceIn(0, if(duration > 0) duration else Long.MAX_VALUE)) } }

	override fun dispatchKeyEvent(event: KeyEvent): Boolean {
		// Keyboards. The keys for music get to it by themselves.
		if(event.keyCode != KeyEvent.KEYCODE_SPACE || currentFocus?.isClickable == true) return super.dispatchKeyEvent(event)
		if(event.action == KeyEvent.ACTION_DOWN && event.repeatCount == 0) toggle()
		return true
	}

	private fun showSpeeds() = sheet(getString(R.string.speed)).with(R.layout.speeds) { view ->
		for((id, times) in SPEEDS) view.findViewById<RadioButton>(id).run {
			isChecked = times == music.times
			setOnClickListener { music.setSpeed(times) }
		}
	}.show()

	private companion object {
		const val WIDEST = 860
	}
}
