package io.github.trafgals.dmid

import android.app.PendingIntent
import android.content.Intent
import android.graphics.Bitmap
import android.net.Uri
import android.util.Log
import android.widget.Toast
import androidx.annotation.OptIn
import androidx.core.net.toUri
import androidx.media3.common.AudioAttributes
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.MediaMetadata
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.common.util.BitmapLoader
import androidx.media3.common.util.UnstableApi
import androidx.media3.common.util.Util
import androidx.media3.datasource.DataSource
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory
import androidx.media3.extractor.DefaultExtractorsFactory
import androidx.media3.session.DefaultMediaNotificationProvider
import androidx.media3.session.MediaSession
import androidx.media3.session.MediaSessionService
import com.google.common.util.concurrent.ListenableFuture
import com.google.common.util.concurrent.SettableFuture
import io.github.trafgals.dmid.core.Diary
import io.github.trafgals.dmid.core.Folders
import io.github.trafgals.dmid.core.Library
import io.github.trafgals.dmid.core.LibraryFile
import io.github.trafgals.dmid.core.LibraryLink
import io.github.trafgals.dmid.core.Line
import io.github.trafgals.dmid.core.Link
import io.github.trafgals.dmid.core.NntpException
import io.github.trafgals.dmid.core.Opened
import io.github.trafgals.dmid.core.Queue
import io.github.trafgals.dmid.core.Reader
import java.io.IOException
import java.util.concurrent.CancellationException
import java.util.concurrent.Executors
import kotlin.concurrent.thread
import kotlin.math.min

/** One thing to listen to. [file]: what the library says of it, if it is from one. */
class Song(val link: Link, val title: String, val file: LibraryFile?)

/**
 * Plays music, one piece after the other, whether or not a screen of the app is to be seen: [MusicService] keeps it going
 * then, and shows it in a notification and on the lock screen. For the main thread, except where it says so.
 */
@OptIn(UnstableApi::class)
class Music(private val app: App) {
	/** What is played, in this order. Other threads look a link up in it. */
	@Volatile var songs = listOf<Song>()
		private set
	/** The library that they are from. */
	var from: LibraryLink? = null
		private set
	var player: ExoPlayer? = null
		private set
	var session: MediaSession? = null
		private set
	/** Why nothing plays, and whether that has to do with the news server. */
	class Problem(val text: String, val server: Boolean)
	var problem: Problem? = null
		private set

	val now: Song? get() = player?.let { songs.getOrNull(it.currentMediaItemIndex) }
	val playing get() = player?.isPlaying == true

	@Volatile private var use: Line.Use? = null
	private val readers = HashMap<String, Reader>() // by the link's id. Guarded by itself
	private val lengths = HashMap<String, Long>() // in milliseconds, of what has played
	private val comeback = app.networks.Comeback()
	private var finding: LibraryLink? = null
	private var folder = Folders.Beside.NONE // what is next to it, if it is in a folder of a library
	private var reading = false // whether more of that is on its way
	private var cut = false // whether there are more songs than those in `songs`
	private var speed = 1f

	init { app.watchers.add { comeback.check() } }

	/**
	 * Plays a file, and then what comes after it in its album or its library. If it is the one that plays, it goes on.
	 * [inside]: the folder of the library that it is in, see [inside].
	 */
	fun play(link: Link, title: String, from: LibraryLink?, inside: String? = null, begin: Boolean = true) {
		if(player != null && now?.link?.id == link.id && from?.id == this.from?.id) {
			if(problem != null) again() else if(begin) Util.handlePlayButtonAction(player)
			return
		}
		save(true)
		val player = player ?: make() ?: return
		problem = null
		comeback.forget()
		this.from = from
		val library = app.library?.takeIf { it.first == from?.id }?.second
		folder = listOf(app.beside, folder).firstOrNull { all -> all.files.any { it.link.id == link.id } } ?: Folders.Beside.NONE
		cut = false
		val file = library?.find(link.id) ?: folder.files.firstOrNull { it.link.id == link.id }
		songs = all(library, link.id).map(::song).around(link).ifEmpty { listOf(Song(link, title, file)) }
		player.setMediaItems(songs.map(::item), songs.indexOfFirst { it.link.id == link.id }, app.position(link))
		player.playWhenReady = begin
		player.prepare()
		if(file == null && from != null) if(inside != null) findFolder(from, link, inside) else findLibrary(from, link) else extend()
		app.changed()
	}
	/** In which folder of the library that is what plays, if it is in one. */
	val inside: String? get() = now?.link?.let(folder::folderOf)
	/** What can be heard together with a file: in its folder, or else in its library. */
	private fun all(library: Library?, id: String): List<LibraryFile> = folder.files.filter { it.sound }.ifEmpty { library?.songs(id).orEmpty() }
	private fun song(f: LibraryFile) = Song(f.link, f.title.ifEmpty { app.getString(R.string.untitled_sound) }, f)
	/** Not all of a library with thousands of songs: every one is told to whoever shows what plays. See [extend]. */
	private fun List<Song>.around(link: Link): List<Song> {
		val at = indexOfFirst { it.link.id == link.id }
		return if(at < 0) listOf() else slice(Queue.around(at, size).also { cut = it.last < size - 1 || folder.next != null })
	}
	/** Before the last of them plays, it is time for the next ones. */
	private fun extend() {
		val player = player ?: return; val from = from ?: return; val at = player.currentMediaItemIndex
		if(!cut || !Queue.ends(at, songs.size)) return
		val last = songs.last().link.id
		// Somebody may have looked at something else in the meantime.
		val all = all(app.library?.takeIf { it.first == from.id }?.second, last)
		if(all.isEmpty()) return findLibrary(from, songs[at].link)
		val more = Queue.more(at, all.indexOfFirst { it.link.id == last }, all.size); val new = all.slice(more.new).map(::song)
		if(new.isEmpty()) return readOn()
		cut = more.new.last < all.size - 1 || folder.next != null
		songs = songs + new
		player.addMediaItems(new.map(::item))
		songs = songs.drop(more.gone)
		player.removeMediaItems(0, more.gone)
	}

	/** The next songs of a very long folder. If that fails, there is another try when the next one begins. */
	private fun readOn() {
		val use = use ?: return; val before = folder
		if(reading || before.next == null) return
		reading = true
		thread {
			val new = try { before.further(20_000, use.pool) { this.use === use } } catch(e: IOException) { null } catch(e: CancellationException) { null }
			app.main.post {
				reading = false
				if(folder !== before) return@post extend() // it is another one by now
				if(new == null) return@post
				folder = new
				if(new.next == null && new.files.size == before.files.size) cut = false
				extend()
				app.changed()
			}
		}
	}

	/** If it was not opened from its library, it takes a moment to know what else is in there. */
	private fun findLibrary(from: LibraryLink, link: Link) {
		if(finding === from) return
		val use = use ?: return; val known = app.store.revision(from); val before = app.library?.takeIf { it.first == from.id }?.second; val wanted = { this.use === use && this.from === from }
		finding = from
		thread {
			val found = try { Library.fetch(from, use.pool, known, before, wanted).around(link, use.pool, wanted) } catch(e: IOException) { null } catch(e: CancellationException) { null }
			app.main.post {
				if(finding === from) finding = null
				if(found == null || this.from !== from) return@post
				app.library = Pair(from.id, found)
				app.store.setRevision(from, found.revision)
				now?.let { setAround(it, found.songs(it.link.id)) }
			}
		}
	}
	/** The same for a folder, which nobody has looked at since the phone has ended the app. */
	private fun findFolder(from: LibraryLink, link: Link, inside: String) {
		if(finding === from) return
		val use = use ?: return; val before = folder
		finding = from
		thread {
			val found = app.around(link, inside, from, use.pool) { this.use === use && this.from === from }
			app.main.post {
				if(finding === from) finding = null
				if(found == null || this.from !== from || folder !== before) return@post
				folder = found
				now?.let { setAround(it, found.files.filter { f -> f.sound }) }
				extend()
			}
		}
	}
	/** Puts what belongs to a song around it. The one that plays must not notice. */
	private fun setAround(now: Song, files: List<LibraryFile>) {
		val player = player ?: return; val all = files.map(::song).around(now.link); val at = all.indexOfFirst { it.link.id == now.link.id }
		if(at < 0) return
		val before = player.currentMediaItemIndex
		songs = all
		player.removeMediaItems(before + 1, player.mediaItemCount)
		player.removeMediaItems(0, before)
		player.replaceMediaItem(0, item(all[at]))
		player.addMediaItems(1, all.drop(at + 1).map(::item))
		player.addMediaItems(0, all.take(at).map(::item))
		app.changed()
	}

	private fun item(song: Song): MediaItem {
		val about = MediaMetadata.Builder().setTitle(song.title)
		song.file?.let { f ->
			about.setArtist(f.artist).setAlbumTitle(f.series).setTrackNumber(f.episode).setDiscNumber(f.season)
			if(f.cover != null) about.setArtworkUri(COVER.toUri().buildUpon().appendPath(f.link.id).build())
		}
		// The type says that this is a file, whatever its name looks like.
		return MediaItem.Builder().setMediaId(song.link.id).setUri(SOUND.toUri().buildUpon().appendPath(song.link.id).build()).setMimeType("audio/any").setMediaMetadata(about.build()).build()
	}

	private fun make(): ExoPlayer? {
		use = app.line.take() ?: return null
		val sources = DataSource.Factory { DmidDataSource(comeback::begin) { reader(it.lastPathSegment!!) } }
		val player = ExoPlayer.Builder(app).setMediaSourceFactory(DefaultMediaSourceFactory(sources, DefaultExtractorsFactory().setConstantBitrateSeekingEnabled(true)).setLoadErrorHandlingPolicy(ErrorPolicy()))
			.setAudioAttributes(AudioAttributes.Builder().setUsage(C.USAGE_MEDIA).setContentType(C.AUDIO_CONTENT_TYPE_MUSIC).build(), true)
			.setHandleAudioBecomingNoisy(true)
			.setWakeMode(C.WAKE_MODE_NETWORK)
			.setSeekBackIncrementMs(STEP).setSeekForwardIncrementMs(STEP)
			.build()
		player.addListener(events)
		player.setPlaybackSpeed(speed)
		this.player = player
		val screen = Intent(app, MusicActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP)
		session = MediaSession.Builder(app, player).setBitmapLoader(pictures).setSessionActivity(PendingIntent.getActivity(app, 0, screen, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)).build()
		// Without it, the music ends some time after the last screen has gone. That is no reason not to play it.
		try { app.startService(Intent(app, MusicService::class.java)) } catch(e: IllegalStateException) { Log.w("dmid", "music", e) }
		return player
	}

	/** For the threads of the player. */
	private fun reader(id: String): Reader {
		val use = use ?: throw IOException("closed"); val song = songs.firstOrNull { it.link.id == id } ?: throw IOException("closed")
		return synchronized(readers) { readers.getOrPut(id) { Reader(song.link, use.pool, min(Runtime.getRuntime().maxMemory() / 6, 48L shl 20)) } }
	}
	/** Except for what plays and what comes next, nothing is needed any more. */
	private fun tidy(all: Boolean = false) {
		val at = player?.currentMediaItemIndex ?: 0; val needed = if(all) setOf() else songs.subList(min(at, songs.size), min(at + 2, songs.size)).map { it.link.id }.toSet()
		val old = synchronized(readers) { readers.keys.filter { it !in needed }.mapNotNull(readers::remove) }
		if(old.isNotEmpty()) thread { old.forEach { it.close() } } // may have to wait for others
	}

	/** Another try, perhaps with other settings for the news server. [begin]: also if it was paused. */
	fun again(begin: Boolean = true) {
		val player = player ?: return
		problem = null
		comeback.forget()
		val old = use
		use = app.line.take()
		old?.close()
		tidy(all = true)
		if(begin) player.play()
		player.prepare()
		app.changed()
	}

	fun setSpeed(times: Float) {
		speed = times
		player?.setPlaybackSpeed(times)
	}
	val times get() = speed

	/** Lets go of everything. */
	fun close() {
		val player = player ?: return
		save(true)
		comeback.forget()
		player.removeListener(events)
		session?.release()
		player.release()
		session = null
		this.player = null
		problem = null
		tidy(all = true)
		songs = listOf()
		folder = Folders.Beside.NONE
		cut = false
		from = null
		use?.close()
		use = null
		app.stopService(Intent(app, MusicService::class.java))
		app.changed()
	}

	// --- How far somebody has got ---

	private fun save(over: Boolean) {
		val p = player ?: return; val song = now ?: return
		if(p.duration > 0) lengths[song.link.id] = p.duration
		save(song, if(p.playbackState == Player.STATE_ENDED) Long.MAX_VALUE else p.currentPosition, over)
	}
	private fun save(song: Song, at: Long, over: Boolean) {
		val long = lengths[song.link.id] ?: return; val seconds = long / 1000.0
		if(Diary.isSong(song.link, seconds)) {
			// Its length is worth knowing, for the lists.
			if(!song.link.shared && app.store.duration(song.link) != long) app.store.setPosition(song.link, 0, long)
			return
		}
		val entry = app.keeper.watched(Opened(song.link, song.title, from?.short, song.file?.cover), min(at, long) / 1000.0, seconds, over)
		// The next chapter of a book
		if(entry?.done == true) songs.getOrNull(songs.indexOf(song) + 1)?.takeIf { it.file!!.duration == 0L || !Diary.isSong(it.link, it.file.duration.toDouble()) }?.let { app.keeper.upNext(Opened(it.link, it.title, from?.short, it.file?.cover)) }
		if(!song.link.shared) app.store.setPosition(song.link, if(at >= long) 0 else at, long)
	}
	private val tick = object : Runnable {
		override fun run() {
			if(!playing) return
			save(false) // the app may be ended without notice
			app.main.postDelayed(this, 10_000)
		}
	}

	// --- What happens while it plays ---

	private val events = object : Player.Listener {
		override fun onPositionDiscontinuity(old: Player.PositionInfo, new: Player.PositionInfo, reason: Int) {
			val left = old.mediaItem?.mediaId ?: return
			if(left == new.mediaItem?.mediaId) return
			songs.firstOrNull { it.link.id == left }?.let { song ->
				if(reason == Player.DISCONTINUITY_REASON_AUTO_TRANSITION) lengths[left] = old.positionMs
				save(song, old.positionMs, true)
			}
		}
		override fun onMediaItemTransition(item: MediaItem?, reason: Int) {
			tidy()
			extend()
			app.changed()
		}
		override fun onMediaMetadataChanged(metadata: MediaMetadata) = app.changed()
		override fun onPlaybackStateChanged(state: Int) {
			if(state == Player.STATE_ENDED) save(true)
			app.changed()
		}
		override fun onPlayWhenReadyChanged(playWhenReady: Boolean, reason: Int) {
			if(!playWhenReady) save(true)
			app.changed()
		}
		override fun onIsPlayingChanged(isPlaying: Boolean) {
			app.main.removeCallbacks(tick)
			if(isPlaying) {
				problem = null
				app.main.postDelayed(tick, 10_000)
			}
			app.changed()
		}
		override fun onPlayerError(error: PlaybackException) {
			val player = player ?: return; val causes = generateSequence(error as Throwable) { it.cause }
			// Its message is meant for the listener and names the server; what lies below it does not.
			val cause = causes.firstOrNull { it is NntpException } ?: causes.lastOrNull { it is IOException }
			if(cause !is NntpException && error.errorCode in UNPLAYABLE) {
				val text = app.getString(R.string.error_sound, now?.title.orEmpty())
				// The others may be all right.
				if(player.hasNextMediaItem()) {
					if(app.visible) Toast.makeText(app, text, Toast.LENGTH_LONG).show()
					player.seekToNextMediaItem()
					player.prepare()
					return
				}
				problem = Problem(text, false)
			} else {
				problem = Problem(cause?.message ?: app.getString(R.string.error_other, error.errorCodeName), cause is NntpException)
				if(cause is NntpException) comeback.plan { again(begin = false) } // it is still to play, unless somebody has paused it
			}
			app.changed()
		}
	}

	// --- Covers ---

	private val far = Executors.newSingleThreadExecutor { Thread(it, "covers").apply { isDaemon = true } }
	/** For this app and for the phone: what [Player.getMediaMetadata] says is the picture of a song. The last one is kept. */
	val pictures = object : BitmapLoader {
		private var last: Pair<Any, ListenableFuture<Bitmap>>? = null

		override fun supportsMimeType(mimeType: String) = Util.isBitmapFactorySupportedMimeType(mimeType)
		// One that is in the file itself
		override fun decodeBitmap(data: ByteArray): ListenableFuture<Bitmap> = once(data.contentHashCode()) { decode(data, SIDE, SIDE) }
		override fun loadBitmap(uri: Uri): ListenableFuture<Bitmap> {
			val cover = songs.firstOrNull { it.link.id == uri.lastPathSegment }?.file?.cover; val use = use
			return once(cover?.id ?: uri) { if(cover == null || use == null) null else decode(Library.readAll(cover, use.pool, 1) { this@Music.use === use }, SIDE, SIDE) }
		}
		@Synchronized private fun once(key: Any, get: () -> Bitmap?): ListenableFuture<Bitmap> {
			// What did not come may come now.
			last?.takeIf { it.first == key }?.second?.takeIf { !it.isDone || try { it.get() != null } catch(e: Exception) { false } }?.let { return it }
			val new = SettableFuture.create<Bitmap>()
			last = Pair(key, new)
			far.execute { try { new.set(get() ?: throw IOException("This is no picture")) } catch(e: Exception) { new.setException(e) } }
			return new
		}
	}

	companion object {
		/** For the buttons and keys that go a little back or on, in milliseconds */
		const val STEP = 10_000L
		private const val SOUND = "dmid://sound"
		private const val COVER = "dmid://cover"
		/** For a large screen, and still small enough for the phone to show elsewhere */
		private const val SIDE = 640
		/** What is wrong with the file, or too much for the phone */
		private val UNPLAYABLE = setOf(PlaybackException.ERROR_CODE_DECODER_INIT_FAILED, PlaybackException.ERROR_CODE_DECODER_QUERY_FAILED, PlaybackException.ERROR_CODE_DECODING_FORMAT_EXCEEDS_CAPABILITIES,
			PlaybackException.ERROR_CODE_DECODING_FORMAT_UNSUPPORTED, PlaybackException.ERROR_CODE_DECODING_FAILED, PlaybackException.ERROR_CODE_PARSING_CONTAINER_MALFORMED, PlaybackException.ERROR_CODE_PARSING_CONTAINER_UNSUPPORTED)
	}
}

/** Keeps the music going when no screen of the app can be seen, and shows it to the phone. */
@OptIn(UnstableApi::class)
class MusicService : MediaSessionService() {
	private val music get() = (application as App).music

	override fun onCreate() {
		super.onCreate()
		setMediaNotificationProvider(DefaultMediaNotificationProvider.Builder(this).setChannelId("music").setChannelName(R.string.music).build().apply { setSmallIcon(R.drawable.ic_notify) })
		music.session?.let(::addSession)
	}
	override fun onGetSession(who: MediaSession.ControllerInfo): MediaSession? = music.session
	override fun onDestroy() {
		// Paused, and forgotten for a while
		music.close()
		super.onDestroy()
	}
}
