package io.github.trafgals.dmid.core

import java.util.Random
import kotlin.math.abs
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

class BackdropTest {
	private fun page(pixels: IntArray, width: Int, height: Int): JSONObject {
		val p = ProcessBuilder("node", "src/test/node/page.js").redirectError(ProcessBuilder.Redirect.INHERIT).start()
		p.outputStream.use { it.write(JSONObject(mapOf("pixels" to JSONArray(pixels.map { v -> v and 0xffffff }), "width" to width, "height" to height)).toString().toByteArray()) }
		return JSONObject(p.inputStream.readBytes().toString(Charsets.UTF_8))
	}

	@Test(timeout = 30000) fun itLooksLikeTheWebPage() {
		val r = Random(5)
		// Of all kinds: random, black, white, and strong colours side by side.
		val pixels = IntArray(144) { if(it < 72) r.nextInt() else intArrayOf(0, 0xffffff, 0xff0000, 0xffff00, 0x0000ff, 0x00ff00)[it / 2 % 6] }
		val (width, height) = listOf(37, 80); val expected = page(pixels, width, height)
		for(tones in Backdrop.Tones.values()) {
			val theirs = expected.getJSONArray(tones.name.lowercase()); val ours = Backdrop.of(pixels, 16, 9).paint(tones, width, height)
			assertEquals(theirs.length(), ours.size * 4)
			for(i in ours.indices) for((k, shift) in listOf(16, 8, 0, 24).withIndex())
				assertTrue("$tones $i $k", abs(theirs.getInt(i * 4 + k) - (ours[i] ushr shift and 255)) <= 1)
		}
	}

	@Test fun everyPixelOfALargePictureCounts() {
		val r = Random(6); val few = IntArray(144) { r.nextInt() or (255 shl 24) }
		fun large(width: Int, height: Int, change: (x: Int, y: Int) -> Int) = IntArray(width * height) { i ->
			val x = i % width; val y = i / width; val p = few[y * 9 / height * 16 + x * 16 / width]
			// The same on average: one pixel is brighter by as much as its neighbour is darker.
			(0..2).fold(255) { all, k -> all shl 8 or (128 + ((p shr 16 - 8 * k and 255) - 128) / 2 + change(x, y)) }
		}
		val plain = Backdrop.of(large(160, 90) { _, _ -> 0 }, 160, 90).paint(Backdrop.Tones.DARK, 20, 40)
		assertArrayEquals(plain, Backdrop.of(large(160, 90) { x, y -> if((x + y) % 2 == 0) 50 else -50 }, 160, 90).paint(Backdrop.Tones.DARK, 20, 40))
		assertArrayEquals(plain, Backdrop.of(large(50, 31) { _, _ -> 0 }, 50, 31).paint(Backdrop.Tones.DARK, 20, 40))
		assertThrows(IllegalArgumentException::class.java) { Backdrop.of(IntArray(15 * 9), 15, 9) }
	}

	@Test fun tellsWhetherAnythingHasChanged() {
		fun flat(colour: Int) = Backdrop.of(IntArray(144) { colour }, 16, 9)
		assertEquals(0.0, flat(0x336699).far(flat(0x336699)), 0.0)
		assertTrue(flat(0x336699).far(flat(0x346799)) < .02)
		assertTrue(flat(0x336699).far(flat(0x333333)) > .05)
		assertEquals(1.0, flat(0).far(flat(0xffffff)), .01)
		// A change in one corner counts as much as it is large.
		assertEquals(1 / 16.0, flat(0).far(Backdrop.of(IntArray(144) { if(it % 16 == 0) 0xffffff else 0 }, 16, 9)), .01)
	}

	@Test fun withoutFootageItIsGreenAndBlue() {
		for(tones in Backdrop.Tones.values()) for(p in Backdrop.PLAIN.paint(tones, 16, 32)) {
			val (r, g, b) = listOf(p shr 16 and 255, p shr 8 and 255, p and 255)
			assertTrue("$tones ${Integer.toHexString(p)}", r <= g + 4 && r <= b + 12)
		}
	}
}
