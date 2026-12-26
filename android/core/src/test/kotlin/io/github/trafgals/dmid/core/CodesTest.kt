package io.github.trafgals.dmid.core

import java.awt.Color
import java.awt.RenderingHints
import java.awt.image.BufferedImage
import java.io.File
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** QR codes that go from one screen to another device. */
class CodesTest {
	private val link = SyncLink.parse(JSONObject(File("../../test/fixtures/dmid-vectors.json").readText()).getJSONObject("note").getString("link"))

	/** The code that the desktop app shows for a text. */
	private fun onTheDesktop(text: String): List<BooleanArray> {
		val p = ProcessBuilder("node", "-e", "console.log(require('../../lib/dmid/qr').encode(process.argv[1]).map(r => r.map(Number).join('')).join('\\n'))", text).redirectError(ProcessBuilder.Redirect.INHERIT).start()
		val lines = p.inputStream.bufferedReader().readLines()
		assertEquals("cubic review 5058286289: the code of the desktop app", 0, p.waitFor())
		return lines.map { l -> BooleanArray(l.length) { l[it] == '1' } }
	}
	/** What a camera sees that is held at an angle in front of a screen: how bright each dot is, with some more at the end of each line. */
	private fun photo(code: List<BooleanArray>, dot: Double, degrees: Double, dark: Int = 40, light: Int = 190, stride: Int = 1300): ByteArray {
		val picture = BufferedImage(WIDTH, HEIGHT, BufferedImage.TYPE_BYTE_GRAY)
		picture.createGraphics().apply {
			setRenderingHint(RenderingHints.KEY_ANTIALIASING, RenderingHints.VALUE_ANTIALIAS_ON)
			color = Color(90, 90, 90)
			fillRect(0, 0, WIDTH, HEIGHT)
			translate(WIDTH / 2, HEIGHT / 2)
			rotate(Math.toRadians(degrees))
			scale(dot, dot)
			translate(-code.size / 2.0, -code.size / 2.0)
			color = Color(light, light, light)
			fillRect(-Codes.BORDER, -Codes.BORDER, code.size + 2 * Codes.BORDER, code.size + 2 * Codes.BORDER)
			color = Color(dark, dark, dark)
			for((y, row) in code.withIndex()) for((x, on) in row.withIndex()) if(on) fill(java.awt.geom.Rectangle2D.Double(x.toDouble(), y.toDouble(), 1.0, 1.0))
			dispose()
		}
		return ByteArray(stride * HEIGHT) { i -> if(i % stride < WIDTH) picture.raster.getSample(i % stride, i / stride, 0).toByte() else 77 }
	}

	@Test fun codesOfTheOtherAppsCanBeRead() {
		val text = link.canonical(); val code = onTheDesktop(text)
		for((dot, degrees) in listOf(10.0 to 0.0, 5.0 to 90.0, 6.5 to 17.0, 4.0 to 180.0, 7.0 to -40.0)) assertEquals("$dot dots, $degrees\u00b0", text, Codes.read(photo(code, dot, degrees), WIDTH, HEIGHT, 1300))
		assertEquals("light on dark", text, Codes.read(photo(code, 6.0, 5.0, dark = 220, light = 30), WIDTH, HEIGHT, 1300))
		assertEquals("a long one", "x".repeat(500), Codes.read(photo(onTheDesktop("x".repeat(500)), 5.0, 3.0), WIDTH, HEIGHT, 1300))
	}

	@Test fun whatThePhoneShowsCanBeRead() {
		val text = SyncLink.create(listOf("alt.binaries.test", "alt.binaries.c++")).canonical(); val code = Codes.make(text)
		assertTrue(code.all { it.size == code.size })
		assertTrue("nothing around it", code.first().any { it } && code.all { it.first() } .not() && code.first().first())
		assertEquals(text, Codes.read(photo(code, 6.0, 10.0), WIDTH, HEIGHT, 1300))
	}

	@Test fun whereThereIsNoCodeNothingIsRead() {
		assertNull(Codes.read(ByteArray(WIDTH * HEIGHT), WIDTH, HEIGHT))
		assertNull(Codes.read(ByteArray(WIDTH * HEIGHT).also { java.util.Random(1).nextBytes(it) }, WIDTH, HEIGHT))
		val broken = onTheDesktop(link.canonical()).mapIndexed { y, row -> if(y in 10..40) BooleanArray(row.size) else row }
		assertNull(Codes.read(photo(broken, 6.0, 0.0), WIDTH, HEIGHT, 1300))
	}

	private companion object {
		const val WIDTH = 1280
		const val HEIGHT = 960
	}
}
