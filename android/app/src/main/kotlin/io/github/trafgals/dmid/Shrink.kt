package io.github.trafgals.dmid

import android.content.Context
import android.graphics.Bitmap
import android.media.MediaDataSource
import android.media.MediaExtractor
import android.media.MediaFormat
import android.media.MediaMetadataRetriever
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.HandlerThread
import android.util.Pair
import androidx.annotation.OptIn
import androidx.core.graphics.scale
import androidx.core.net.toUri
import androidx.media3.common.C
import androidx.media3.common.Effect
import androidx.media3.common.MediaItem
import androidx.media3.common.MimeTypes
import androidx.media3.common.audio.AudioProcessor
import androidx.media3.common.audio.ChannelMixingAudioProcessor
import androidx.media3.common.audio.ChannelMixingMatrix
import androidx.media3.common.util.Clock
import androidx.media3.common.util.UnstableApi
import androidx.media3.common.util.Util
import androidx.media3.datasource.BaseDataSource
import androidx.media3.datasource.DataSource
import androidx.media3.datasource.DataSpec
import androidx.media3.effect.FrameDropEffect
import androidx.media3.effect.Presentation
import androidx.media3.exoplayer.RendererCapabilities
import androidx.media3.exoplayer.source.ProgressiveMediaSource
import androidx.media3.exoplayer.trackselection.DefaultTrackSelector
import androidx.media3.exoplayer.trackselection.ExoTrackSelection
import androidx.media3.inspector.MetadataRetriever
import androidx.media3.transformer.AudioEncoderSettings
import androidx.media3.transformer.Composition
import androidx.media3.transformer.DefaultDecoderFactory
import androidx.media3.transformer.DefaultEncoderFactory
import androidx.media3.transformer.EditedMediaItem
import androidx.media3.transformer.EditedMediaItemSequence
import androidx.media3.transformer.Effects
import androidx.media3.transformer.ExoPlayerAssetLoader
import androidx.media3.transformer.ExportException
import androidx.media3.transformer.ExportResult
import androidx.media3.transformer.InAppMp4Muxer
import androidx.media3.transformer.ProgressHolder
import androidx.media3.transformer.Transformer
import androidx.media3.transformer.VideoEncoderSettings
import io.github.trafgals.dmid.core.FileSource
import io.github.trafgals.dmid.core.Made
import io.github.trafgals.dmid.core.Mp4
import io.github.trafgals.dmid.core.Plan
import io.github.trafgals.dmid.core.Source
import io.github.trafgals.dmid.core.Spoken
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.util.concurrent.CancellationException
import java.util.concurrent.CompletableFuture
import java.util.concurrent.ExecutionException
import kotlin.math.ceil

/**
 * Of several sound tracks, the first one that the phone can read. Otherwise it would be that with the most channels, or in
 * the language of the phone, and a player would show it under the wrong name.
 */
@OptIn(UnstableApi::class)
private class FirstSound(context: Context) : DefaultTrackSelector(context, Parameters.Builder().setForceHighestSupportedBitrate(true).setConstrainAudioChannelCountToDeviceCapabilities(false).build()) {
	override fun selectAudioTrack(tracks: MappedTrackInfo, support: Array<Array<IntArray>>, mixed: IntArray, wanted: Parameters): Pair<ExoTrackSelection.Definition, Int>? {
		for(r in 0 until tracks.rendererCount) if(tracks.getRendererType(r) == C.TRACK_TYPE_AUDIO) for(g in 0 until tracks.getTrackGroups(r).length)
			if(RendererCapabilities.getFormatSupport(support[r][g][0]) == C.FORMAT_HANDLED) return Pair(ExoTrackSelection.Definition(tracks.getTrackGroups(r)[g], 0), r)
		return super.selectAudioTrack(tracks, support, mixed, wanted)
	}
}

/**
 * Makes smaller versions of a video, and still pictures, with the phone's own encoder. Ends with a
 * [CancellationException] when [wanted] turns false.
 */
@OptIn(UnstableApi::class)
class Shrink(private val context: Context, private val wanted: () -> Boolean, private val progress: (Double) -> Unit) {
	/** What a video is like. The sides are those that it is shown with. [sounds]: its sound tracks, or null if it has none. */
	private class About(val width: Int, val height: Int, val duration: Double, val rate: Double, val sounds: List<Spoken>?)

	/** Null if the video is small enough as it is. */
	fun make(open: () -> Source, sizes: List<Int>, stills: Boolean, folder: File): Made? {
		val about: About; val bitrate: Long
		open().use {
			about = look(it) ?: read(open) ?: throw IOException(context.getString(R.string.no_convert, context.getString(R.string.not_readable)))
			bitrate = (it.length * 8 / about.duration).toLong()
		}
		val plan = Plan.of(about.width, about.height, about.duration, bitrate, sizes, stills)
		if(plan.versions.isEmpty() && plan.stills == null) return null
		// Reading a large picture is most of the work, so each one is made from the next larger one.
		var from = open; var before = about; val clips = ArrayList<Made.Clip>()
		val efforts = ArrayDeque<Double>()
		plan.versions.reversed().fold(about.width.toDouble() * about.height) { size, v -> efforts.add(size); v.width.toDouble() * v.height }
		val all = if(plan.versions.isEmpty()) 1.0 else efforts.sum() / if(plan.stills == null) 1.0 else .9
		var done = 0.0
		for(v in plan.versions.reversed()) {
			val file = File(folder, "${v.size}.mp4"); val effort = efforts.removeFirst()
			convert(from, before, v, file) { progress((done + it * effort) / all) }
			done += effort
			val result = FileSource(file).use { look(it) }
			if(result == null || !Plan.whole(result.duration, about.duration)) throw IOException(context.getString(R.string.no_convert, context.getString(R.string.cut_short)))
			clips.add(0, Made.Clip(file.name, result.width, result.height, result.duration))
			from = { FileSource(file) }
			before = result
		}
		return Made(about.width, about.height, about.duration, clips, plan.stills?.let { album(from, about.duration, it, File(folder, "stills")) { share -> progress((done + share * (all - done)) / all) } }, about.sounds.orEmpty())
	}

	private fun look(file: Source): About? {
		val m = MediaMetadataRetriever()
		try {
			m.setDataSource(Media(file))
			fun number(key: Int) = m.extractMetadata(key)?.toLongOrNull() ?: 0
			val width = number(MediaMetadataRetriever.METADATA_KEY_VIDEO_WIDTH).toInt(); val height = number(MediaMetadataRetriever.METADATA_KEY_VIDEO_HEIGHT).toInt()
			val duration = number(MediaMetadataRetriever.METADATA_KEY_DURATION) / 1000.0
			if(width <= 0 || height <= 0 || duration <= 0) return null
			val frames = if(Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) number(MediaMetadataRetriever.METADATA_KEY_VIDEO_FRAME_COUNT) else 0
			val upright = number(MediaMetadataRetriever.METADATA_KEY_VIDEO_ROTATION) % 180 == 0L
			return About(if(upright) width else height, if(upright) height else width, duration, if(frames > 0) frames / duration else rate(file), if(m.extractMetadata(MediaMetadataRetriever.METADATA_KEY_HAS_AUDIO) != null) sounds(file) else null)
		} catch(e: RuntimeException) { return null } finally { m.release() }
	}
	private fun tracks(file: Source, type: String): List<MediaFormat> {
		val x = MediaExtractor()
		return try {
			x.setDataSource(Media(file))
			(0 until x.trackCount).map(x::getTrackFormat).filter { it.getString(MediaFormat.KEY_MIME).orEmpty().startsWith(type) }
		} catch(e: IOException) { listOf() } finally { x.release() }
	}
	private fun rate(file: Source) = tracks(file, "video/").firstOrNull { it.containsKey(MediaFormat.KEY_FRAME_RATE) }?.getInteger(MediaFormat.KEY_FRAME_RATE)?.toDouble() ?: 30.0
	private fun sounds(file: Source) = tracks(file, "audio/").map { spoken(it.getString(MediaFormat.KEY_LANGUAGE), null) }
	/** "eng" is the same as "en", which is what the lists of versions say. */
	private fun spoken(language: String?, title: String?) = Spoken.of(language?.let(Util::normalizeLanguageCode)?.takeIf { it != C.LANGUAGE_UNDETERMINED }, title)
	/** The same from the player's own reader. It knows more kinds of files than older phones do: on Android 8, for example, VP9 in an MP4 file. */
	private fun read(open: () -> Source): About? = MetadataRetriever.Builder(context, VIDEO).setMediaSourceFactory(source(open)).build().use { r ->
		try {
			val tracks = r.retrieveTrackGroups().get().let { all -> (0 until all.length).map { all[it].getFormat(0) } }
			val video = tracks.firstOrNull { MimeTypes.isVideo(it.sampleMimeType) }; val duration = r.retrieveDurationUs().get() / 1e6
			if(video == null || video.width <= 0 || video.height <= 0 || duration <= 0) return null
			val upright = video.rotationDegrees % 180 == 0
			About(if(upright) video.width else video.height, if(upright) video.height else video.width, duration, if(video.frameRate > 0) video.frameRate.toDouble() else 30.0, tracks.filter { MimeTypes.isAudio(it.sampleMimeType) }.map { spoken(it.language, it.label) }.ifEmpty { null })
		} catch(e: ExecutionException) { null }
	}
	private fun source(open: () -> Source) = ProgressiveMediaSource.Factory(DataSource.Factory { SourceData(open) })

	private fun convert(open: () -> Source, about: About, to: Plan.Small, file: File, progress: (Double) -> Unit) {
		val effects = ArrayList<Effect>()
		if(about.rate > 30.5) effects.add(FrameDropEffect.createDefaultFrameDropEffect(Plan.rate(about.rate).toFloat()))
		effects.add(Presentation.createForShortSide(minOf(to.width, to.height)).copyWithUnsetSideRoundedTo(2))
		val sound: List<AudioProcessor> = listOf(ChannelMixingAudioProcessor().apply { (1..8).forEach { putChannelMixingMatrix(stereo(it)) } })
		val item = EditedMediaItem.Builder(VIDEO).setEffects(Effects(sound, effects)).build()
		// Frames that nobody can see without HDR would look grey, so they are translated.
		val work = Composition.Builder(listOf(item).let { if(about.sounds != null) EditedMediaItemSequence.withAudioAndVideoFrom(it) else EditedMediaItemSequence.withVideoFrom(it) }).setHdrMode(Composition.HDR_MODE_TONE_MAP_HDR_TO_SDR_USING_OPEN_GL).build()
		val over = CompletableFuture<Unit>(); val holder = ProgressHolder()
		val thread = HandlerThread("shrink").apply { start() }; val hand = Handler(thread.looper)
		lateinit var transformer: Transformer
		hand.post {
			try {
				transformer = Transformer.Builder(context).setLooper(thread.looper)
					.setAssetLoaderFactory(ExoPlayerAssetLoader.Factory(context, DefaultDecoderFactory.Builder(context).setEnableDecoderFallback(true).build(), Clock.DEFAULT, source(open), ::FirstSound, null, null))
					.setEncoderFactory(DefaultEncoderFactory.Builder(context).setEnableFallback(true)
						// The phone keeps to an average, and the numbers in the plan are the most that there should be.
						.setRequestedVideoEncoderSettings(VideoEncoderSettings.Builder().setBitrate(to.bitrate * 4 / 5).setiFrameIntervalSeconds(Plan.KEY_SECONDS.toFloat()).build())
						.setRequestedAudioEncoderSettings(AudioEncoderSettings.Builder().setBitrate(Plan.AUDIO).build()).build())
					// Nothing of what the file says about itself: that could be where it was filmed.
					.setMuxerFactory(InAppMp4Muxer.Factory { it.clear() }.setAttemptStreamableOutputEnabled(false))
					.setVideoMimeType(MimeTypes.VIDEO_H264).setAudioMimeType(MimeTypes.AUDIO_AAC)
					.setMaxDelayBetweenMuxerSamplesMs(120_000) // the phone may be busy with other things
					.addListener(object : Transformer.Listener {
						override fun onCompleted(what: Composition, result: ExportResult) { over.complete(Unit) }
						override fun onError(what: Composition, result: ExportResult, e: ExportException) { over.completeExceptionally(e) }
					}).build()
				transformer.start(work, file.path)
			} catch(e: RuntimeException) { over.completeExceptionally(e) }
		}
		val watch = object : Runnable {
			override fun run() {
				if(over.isDone) return
				if(!wanted()) {
					transformer.cancel()
					over.completeExceptionally(CancellationException())
					return
				}
				if(transformer.getProgress(holder) == Transformer.PROGRESS_STATE_AVAILABLE) progress(holder.progress / 100.0)
				hand.postDelayed(this, 400)
			}
		}
		hand.post(watch)
		try { over.get() } catch(e: ExecutionException) {
			val cause = e.cause!!
			if(cause is CancellationException) throw cause
			throw IOException(context.getString(R.string.no_convert, (cause as? ExportException)?.errorCodeName?.removePrefix("ERROR_CODE_")?.lowercase()?.replace('_', ' ') ?: cause.message ?: cause.toString()), cause)
		} finally { thread.quitSafely() }
		tidy(file)
	}

	/**
	 * Puts its index at the front, else playing could not begin before the end has been read. The library could do that,
	 * but only for a few minutes of video, and with 400 kB of unused room in it.
	 */
	private fun tidy(file: File) {
		val source = FileSource(file)
		try {
			val other = File(file.path + ".new"); val clean = Mp4.clean(source); val buffer = ByteArray(1 shl 18)
			FileOutputStream(other).use {
				var at = 0L
				while(at < clean.length) {
					val n = clean.read(at, buffer, 0, buffer.size)
					if(n <= 0) throw IOException("Cannot read $file")
					it.write(buffer, 0, n)
					at += n
				}
			}
			if(!other.renameTo(file)) throw IOException("Cannot write $file")
		} finally { source.close() }
	}

	/** One picture for every so many seconds, one file after the other. Null if there are none: the smaller versions are good without them. */
	private fun album(open: () -> Source, duration: Double, plan: Plan.Stills, file: File, progress: (Double) -> Unit): Made.Album? {
		val many = maxOf(1, ceil(duration / plan.every).toInt()); val m = MediaMetadataRetriever()
		val sizes = open().use { source ->
			try {
				m.setDataSource(Media(source))
				FileOutputStream(file).buffered().use { out ->
					Made.Album.write(many, out, progress) { i ->
						if(!wanted()) throw CancellationException()
						frame(m, i * plan.every * 1000000L, plan.width, plan.height)?.let { picture -> ByteArrayOutputStream().also { picture.compress(Bitmap.CompressFormat.JPEG, 72, it) }.toByteArray() }
					}
				}
			} catch(e: RuntimeException) { if(e is CancellationException) throw e else listOf() } finally { m.release() }
		}
		return if(sizes.isEmpty()) null else Made.Album(file.name, plan.every, plan.width, plan.height, sizes)
	}

	companion object {
		/** Where it really comes from is up to [SourceData]. */
		private val VIDEO = MediaItem.fromUri("dmid:video".toUri())

		/** A picture of a video at a time in microseconds. */
		fun frame(m: MediaMetadataRetriever, at: Long, width: Int, height: Int): Bitmap? =
			if(Build.VERSION.SDK_INT >= Build.VERSION_CODES.O_MR1) m.getScaledFrameAtTime(at, MediaMetadataRetriever.OPTION_CLOSEST, width, height)?.let { if(it.width == width && it.height == height) it else it.scale(width, height) }
			else m.getFrameAtTime(at, MediaMetadataRetriever.OPTION_CLOSEST)?.scale(width, height)

		/** How sound of so many channels becomes stereo: that of the middle and of the back comes from both sides. One channel stays one. */
		private fun stereo(channels: Int): ChannelMixingMatrix {
			if(channels <= 2) return ChannelMixingMatrix(channels, channels, FloatArray(channels * channels) { if(it % (channels + 1) == 0) 1f else 0f })
			// left and right, and where the others are: the middle, the deep one, and those behind
			val rows = when(channels) {
				3 -> "LRM"
				4 -> "LRlr"
				5 -> "LRMlr"
				6 -> "LRMDlr"
				7 -> "LRMDlrb"
				else -> "LRMDlrlr"
			}
			fun share(c: Char, left: Boolean) = when(c) {
				'L' -> if(left) 1f else 0f
				'R' -> if(left) 0f else 1f
				'M' -> .7f
				'l' -> if(left) .7f else 0f
				'r' -> if(left) 0f else .7f
				'b' -> .5f
				else -> 0f
			}
			val most = rows.sumOf { share(it, true).toDouble() }.toFloat()
			return ChannelMixingMatrix(channels, 2, FloatArray(channels * 2) { share(rows[it / 2], it % 2 == 0) / most })
		}
	}

	private class Media(private val file: Source) : MediaDataSource() {
		override fun getSize() = file.length
		override fun readAt(at: Long, to: ByteArray, offset: Int, count: Int): Int = if(count == 0) 0 else file.read(at, to, offset, count).let { if(it <= 0) -1 else it }
		override fun close() {} // whoever has opened it does that
	}

	private class SourceData(private val open: () -> Source) : BaseDataSource(false) {
		private var file: Source? = null
		private var uri: Uri? = null
		private var at = 0L
		private var left = 0L

		override fun open(spec: DataSpec): Long {
			transferInitializing(spec)
			uri = spec.uri
			val file = file ?: open().also { file = it }
			at = spec.position
			left = if(spec.length == C.LENGTH_UNSET.toLong()) file.length - at else spec.length
			if(left < 0) throw IOException("beyond the end")
			transferStarted(spec)
			return left
		}
		override fun read(buffer: ByteArray, offset: Int, length: Int): Int {
			if(length == 0) return 0
			if(left == 0L) return C.RESULT_END_OF_INPUT
			val n = file!!.read(at, buffer, offset, minOf(length.toLong(), left).toInt())
			if(n <= 0) return C.RESULT_END_OF_INPUT
			at += n
			left -= n
			bytesTransferred(n)
			return n
		}
		override fun getUri() = uri
		override fun close() {
			uri = null
			file?.let {
				file = null
				it.close()
				transferEnded()
			}
		}
	}
}
