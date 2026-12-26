package io.github.trafgals.dmid

import android.net.Uri
import androidx.annotation.OptIn
import androidx.media3.common.C
import androidx.media3.common.PlaybackException
import androidx.media3.common.util.UnstableApi
import androidx.media3.datasource.BaseDataSource
import androidx.media3.datasource.ByteArrayDataSource
import androidx.media3.datasource.DataSource
import androidx.media3.datasource.DataSourceException
import androidx.media3.datasource.DataSpec
import androidx.media3.datasource.TransferListener
import androidx.media3.exoplayer.upstream.DefaultLoadErrorHandlingPolicy
import androidx.media3.exoplayer.upstream.LoadErrorHandlingPolicy
import io.github.trafgals.dmid.core.NntpException
import io.github.trafgals.dmid.core.Reader

/** Lets the player read uploads as if they were files. [find] says who reads what is at an address, and [begins] is told of each try, both on any thread. */
@OptIn(UnstableApi::class)
class DmidDataSource(private val begins: () -> Unit, private val find: (Uri) -> Reader) : BaseDataSource(true) {
	private var uri: Uri? = null
	private var stream: Reader.Stream? = null
	private var left = 0L

	override fun open(spec: DataSpec): Long {
		begins()
		transferInitializing(spec)
		val reader = find(spec.uri); val length = reader.length
		if(spec.position > length) throw DataSourceException(PlaybackException.ERROR_CODE_IO_READ_POSITION_OUT_OF_RANGE)
		uri = spec.uri
		left = length - spec.position
		if(spec.length != C.LENGTH_UNSET.toLong()) left = minOf(left, spec.length)
		stream = reader.open(spec.position)
		transferStarted(spec)
		return left
	}

	override fun read(buffer: ByteArray, offset: Int, length: Int): Int {
		if(length == 0) return 0
		if(left == 0L) return C.RESULT_END_OF_INPUT
		val n = stream!!.read(buffer, offset, minOf(length.toLong(), left).toInt())
		left -= n
		bytesTransferred(n)
		return n
	}

	override fun getUri(): Uri? = uri

	override fun close() {
		uri = null
		stream?.let {
			stream = null
			it.close()
			transferEnded()
		}
	}
}

/** Trying a wrong password again and again can lock an account. */
@OptIn(UnstableApi::class)
class ErrorPolicy : DefaultLoadErrorHandlingPolicy() {
	override fun getRetryDelayMsFor(info: LoadErrorHandlingPolicy.LoadErrorInfo) =
		if((info.exception as? NntpException)?.kind == NntpException.Kind.AUTH) C.TIME_UNSET else super.getRetryDelayMsFor(info)
}

/** The film itself, or subtitles that are not in it: [text] gets those with a number. The address tells which of them the player wants. */
@OptIn(UnstableApi::class)
class FilmSource(private val film: DataSource, private val text: (Int) -> String) : DataSource {
	private var now = film
	private val listeners = ArrayList<TransferListener>()

	override fun open(spec: DataSpec): Long {
		now = if(spec.uri.authority == SUBTITLES) ByteArrayDataSource(text(spec.uri.lastPathSegment!!.toInt()).toByteArray()).also { listeners.forEach(it::addTransferListener) } else film
		return now.open(spec)
	}
	override fun read(buffer: ByteArray, offset: Int, length: Int): Int = now.read(buffer, offset, length)
	override fun getUri(): Uri? = now.uri
	override fun close() = now.close()
	override fun addTransferListener(listener: TransferListener) {
		listeners.add(listener)
		film.addTransferListener(listener)
	}

	companion object {
		private const val SUBTITLES = "subtitles"
		fun film(name: String): Uri = Uri.Builder().scheme("dmid").authority("video").appendPath(name).build()
		fun subtitles(n: Int): Uri = Uri.Builder().scheme("dmid").authority(SUBTITLES).appendPath(n.toString()).build()
	}
}
