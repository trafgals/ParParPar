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
		// A change at one edge or in one corner counts as much as it is large.
		assertEquals(1 / 16.0, flat(0).far(Backdrop.of(IntArray(144) { if(it % 16 == 0) 0xffffff else 0 }, 16, 9)), .001)
		assertEquals(1 / 144.0, flat(0).far(Backdrop.of(IntArray(144) { if(it == 0) 0xffffff else 0 }, 16, 9)), .001)
	}

	/** On every pane, by day and by night, with any footage behind it. The colours are those of the app. */
	@Test fun everythingCanBeRead() {
		val steps = listOf(0, 51, 102, 153, 204, 255)
		val anything = steps.flatMap { r -> steps.flatMap { g -> steps.map { b -> doubleArrayOf(r.toDouble(), g.toDouble(), b.toDouble()) } } }
		fun parts(argb: Int) = DoubleArray(3) { (argb shr 16 - 8 * it and 255).toDouble() }
		fun light(c: DoubleArray) = c.map { (it / 255).let { v -> if(v <= .04045) v / 12.92 else Math.pow((v + .055) / 1.055, 2.4) } }.let { (r, g, b) -> .2126 * r + .7152 * g + .0722 * b }
		fun contrast(a: DoubleArray, b: DoubleArray) = listOf(light(a), light(b)).sorted().let { (dark, bright) -> (bright + .05) / (dark + .05) }
		fun colours(folder: String) = Regex("<color name=\"(\\w+)\">#([0-9A-F]+)</color>").findAll(java.io.File("../app/src/main/res/$folder/colors.xml").readText())
			.associate { it.groupValues[1] to it.groupValues[2].padStart(8, 'F').toLong(16).toInt() }
		val day = colours("values"); val night = day + colours("values-night"); val bad = ArrayList<String>()
		for((when_, all, tones) in listOf(Triple("day", day, Backdrop.Tones.LIGHT), Triple("night", night, Backdrop.Tones.DARK))) {
			val footage = anything.map { c -> parts(Backdrop.of(IntArray(144) { c.fold(255) { v, k -> v shl 8 or k.toInt() } }, 16, 9).paint(tones, 1, 1)[0]) }
			/** [layers] lie on each other, the last one at the top. */
			fun check(behind: List<DoubleArray>, layers: String, texts: String) {
				val grounds = behind.map { layers.split(" ").filter { it.isNotEmpty() }.fold(it) { ground, name ->
					val c = all.getValue(name); val share = (c ushr 24) / 255.0; val top = parts(c)
					DoubleArray(3) { k -> top[k] * share + ground[k] * (1 - share) }
				} }
				for(text in texts.split(" ")) {
					val least = grounds.minOf { contrast(if(text == "white") parts(0xffffff) else parts(all.getValue(text)), it) }
					if(least < 4.5) bad.add("%s, %s on [%s]: %.2f".format(when_, text, layers, least))
				}
			}
			for(layers in listOf("", "pane", "pane sheen_first", "pane sheen_last", "well", "pane well", "pane sheen_first well", "pane sheen_last well")) check(footage, layers, "text quiet bad")
			for(glass in listOf("over", "over_sharp")) {
				// Pictures scroll by behind the bars. What is chosen in one looks as if it was pressed.
				for(more in listOf("", " sheen_first", " sheen_last")) {
					check(anything, glass + more, "text quiet")
					check(anything, "$glass$more press", "text")
				}
				// They are behind the sheets too, but dimmed.
				val dimmed = anything.map { c -> DoubleArray(3) { c[it] * .65 } }
				for(more in listOf(" sheen_first", " sheen_last")) {
					check(dimmed, "$glass$more well", "text quiet")
					check(dimmed, "$glass$more well press", "text")
				}
			}
			check(anything, "accent", "on_accent")
			check(anything, "badge", "white")
			check(anything, "film", "white")
			check(anything, "film film_edge", "white")
		}
		assertEquals("", bad.joinToString("\n"))
	}

	@Test fun withoutFootageItIsGreenAndBlue() {
		for(tones in Backdrop.Tones.values()) for(p in Backdrop.PLAIN.paint(tones, 16, 32)) {
			val (r, g, b) = listOf(p shr 16 and 255, p shr 8 and 255, p and 255)
			assertTrue("$tones ${Integer.toHexString(p)}", r <= g + 4 && r <= b + 12)
		}
	}
}
