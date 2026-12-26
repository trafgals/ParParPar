package io.github.trafgals.dmid.core

import com.google.zxing.BinaryBitmap
import com.google.zxing.DecodeHintType
import com.google.zxing.LuminanceSource
import com.google.zxing.PlanarYUVLuminanceSource
import com.google.zxing.ReaderException
import com.google.zxing.common.HybridBinarizer
import com.google.zxing.qrcode.QRCodeReader
import com.google.zxing.qrcode.decoder.ErrorCorrectionLevel
import com.google.zxing.qrcode.encoder.Encoder

/** QR codes, for links that go from one screen to another device. */
object Codes {
	/** How many light dots there have to be around a code. */
	const val BORDER = 4
	private val HINTS = mapOf(DecodeHintType.TRY_HARDER to true)

	/** The code for a text: its lines, and in them true for every dark dot. */
	fun make(text: String): List<BooleanArray> {
		val dots = Encoder.encode(text, ErrorCorrectionLevel.M).matrix
		return List(dots.height) { y -> BooleanArray(dots.width) { x -> dots.get(x, y).toInt() == 1 } }
	}

	/**
	 * What a code says that is somewhere in a picture, or null if none can be read. [light] is how bright each dot of the
	 * picture is, and a line of it takes up [stride] bytes.
	 */
	fun read(light: ByteArray, width: Int, height: Int, stride: Int = width): String? {
		val picture = PlanarYUVLuminanceSource(light, stride, height, 0, 0, width, height, false)
		// Some programs turn everything around at night.
		return read(picture) ?: read(picture.invert())
	}
	private fun read(picture: LuminanceSource): String? = try { QRCodeReader().decode(BinaryBitmap(HybridBinarizer(picture)), HINTS).text } catch(e: ReaderException) { null }
}
