package io.github.trafgals.dmid.core

import java.io.File
import org.junit.Test
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.json.JSONObject

/** That test/bench/dmid-bench.js can measure this code, also with encrypted connections (cubic review 6504241189 P2, P3). */
class BenchTest {
	@Test fun itMeasuresEncryptedConnections() {
		// dmid-bench.js makes a certificate with it. CI has it, but not every computer does.
		// An old one does not know -addext (cubic review 5057883411).
		val key = File.createTempFile("dmid", ".pem").apply { deleteOnExit() }
		assumeTrue("openssl cannot make a certificate", try {
			ProcessBuilder("openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", key.path, "-out", key.path, "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost")
				.redirectErrorStream(true).redirectOutput(ProcessBuilder.Redirect.DISCARD).start().waitFor() == 0
		} catch(e: java.io.IOException) { false })
		val java = "\"${System.getProperty("java.home")}/bin/java\" -cp \"${System.getProperty("java.class.path")}\" io.github.trafgals.dmid.core.Bench"
		val p = ProcessBuilder("node", "../../test/bench/dmid-bench.js", "--with=$java", "--tls", "--json", "--size=2M", "--runs=1", "--connections=2", "download").redirectErrorStream(true).start()
		val said = p.inputStream.bufferedReader().readText()
		assertEquals(said, 0, p.waitFor())
		val got = JSONObject(said.trim().lines().last()).getJSONObject("download")
		assertTrue(said, got.getDouble("speed") > 0)
		// Unknown is not the same as none.
		if(File("/proc/self/status").exists()) assertTrue(said, got.getDouble("memory") > 1) else assertTrue(said, got.isNull("memory"))
	}
}
