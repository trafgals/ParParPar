package io.github.trafgals.dmid.core

import java.util.Random
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

class PlanTest {
	@Test(timeout = 30000) fun theSameAsTheCommandLineTool() {
		val r = Random(7); val all = Plan.SIZES.keys.toList()
		val videos = List(400) {
			val side = listOf(144, 200, 240, 480, 540, 720, 1079, 1080, 1440, 2160, 4320)[r.nextInt(11)]; val other = side + r.nextInt(side * 2); val upright = r.nextBoolean()
			mapOf("width" to if(upright) side else other, "height" to if(upright) other else side, "duration" to listOf(.4, 3.5, 25.0, 199.9, 200.0, 3600.5, 86400.0)[r.nextInt(7)],
				"bitrate" to listOf(0, 100_000, 595_000, 1_461_334, 5_000_000, 50_000_000)[r.nextInt(6)], "sizes" to all.filter { r.nextInt(3) == 0 }, "stills" to r.nextBoolean())
		}
		val p = ProcessBuilder("node", "src/test/node/plan.js").redirectError(ProcessBuilder.Redirect.INHERIT).start()
		p.outputStream.use { it.write(JSONArray(videos).toString().toByteArray()) }
		val expected = JSONArray(p.inputStream.readBytes().toString(Charsets.UTF_8))
		var made = 0
		for((i, v) in videos.withIndex()) {
			@Suppress("UNCHECKED_CAST")
			val plan = Plan.of(v["width"] as Int, v["height"] as Int, v["duration"] as Double, (v["bitrate"] as Int).toLong(), v["sizes"] as List<Int>, v["stills"] as Boolean)
			val o = expected.getJSONObject(i)
			assertEquals("$v", o.getJSONArray("versions").map { "${it.getInt("size")} ${it.getInt("width")}x${it.getInt("height")} ${it.getInt("maxrate")}" },
				plan.versions.map { "${it.size} ${it.width}x${it.height} ${it.bitrate}" })
			assertEquals("$v", o.optJSONObject("stills")?.let { "${it.getInt("every")} ${it.getInt("width")}x${it.getInt("height")}" }, plan.stills?.let { "${it.every} ${it.width}x${it.height}" })
			if(plan.stills != null) made++
		}
		assertTrue(made > 50)
		assertThrows(IllegalArgumentException::class.java) { Plan.of(100, 100, 1.0, 0, listOf(500), true) }
	}
	private fun <T> JSONArray.map(get: (JSONObject) -> T) = List(length()) { get(getJSONObject(it)) }

	@Test fun picturesPerSecond() {
		for((fps, expected) in listOf(24.0 to 24.0, 25.0 to 25.0, 30.0 to 30.0, 50.0 to 25.0, 60.0 to 30.0, 120.0 to 30.0, 240.0 to 30.0)) assertEquals(expected, Plan.rate(fps), .01)
	}

	/** Review 6490821420. */
	@Test fun whatStopsInTheMiddleIsNotWhole() {
		for((made, from) in listOf(3600.0 to 3600.0, 3530.0 to 3600.0, 8.0 to 10.0, 1.8 to 2.0, .8 to 1.0, .05 to .1, 12.0 to 10.0)) assertTrue("$made of $from", Plan.whole(made, from))
		for((made, from) in listOf(3500.0 to 3600.0, 7.0 to 10.0, 1.0 to 2.0, .1 to 2.0, .5 to 1.0)) assertFalse("$made of $from", Plan.whole(made, from))
	}
}
