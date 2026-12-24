package io.github.trafgals.dmid

import android.net.Uri
import androidx.annotation.OptIn
import androidx.media3.common.C
import androidx.media3.common.PlaybackException
import androidx.media3.common.util.UnstableApi
import androidx.media3.datasource.BaseDataSource
import androidx.media3.datasource.DataSourceException
import androidx.media3.datasource.DataSpec
import io.github.trafgals.dmid.core.Reader

/** Lets the player read an upload as if it were a file. [begins] is told of each try, on any thread. */
@OptIn(UnstableApi::class)
class DmidDataSource(private val reader: Reader, private val length: Long, private val begins: () -> Unit) : BaseDataSource(true) {
	private var uri: Uri? = null
	private var stream: Reader.Stream? = null
	private var left = 0L

	override fun open(spec: DataSpec): Long {
		begins()
		transferInitializing(spec)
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
