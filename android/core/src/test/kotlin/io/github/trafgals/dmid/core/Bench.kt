package io.github.trafgals.dmid.core

import com.sun.management.OperatingSystemMXBean
import java.io.File
import java.lang.management.ManagementFactory
import java.security.KeyStore
import java.security.cert.CertificateFactory
import javax.net.ssl.SSLContext
import javax.net.ssl.TrustManagerFactory
import org.json.JSONObject

/**
 * Does the work for test/bench/dmid-bench.js, which measures how fast it is. Each line of JSON says what to do, and gets
 * one as an answer. `./gradlew :core:bench` runs it.
 */
object Bench {
	private val times = Times(visible = listOf(5))
	private val posting = Posting(listOf("alt.binaries.test"), "bench <bench@example.com>")

	@JvmStatic fun main(args: Array<String>) {
		val system = ManagementFactory.getOperatingSystemMXBean() as OperatingSystemMXBean
		for(line in generateSequence(::readLine)) {
			val what = JSONObject(line); val config = what.getJSONObject("config")
			if(config.has("ca")) trust(config.getString("ca"))
			val pool = Pool(config.run { Server(getString("host"), getInt("port"), optBoolean("tls"), optString("user"), optString("pass"), getInt("connections")) })
			System.gc()
			val cpu = system.processCpuTime; val from = System.nanoTime()
			val out = work(what.getString("name"), what.getJSONObject("job"), pool, File(what.getString("dir")))
			val ms = (System.nanoTime() - from) / 1e6; val used = (system.processCpuTime - cpu) / 1e6
			pool.close()
			// The most that this process ever needed, in kB. Only Linux tells.
			val memory = File("/proc/self/status").let { f -> if(f.exists()) f.readLines().first { it.startsWith("VmHWM") }.filter { it.isDigit() }.toLong() * 1024 else null }
			println(JSONObject(mapOf("ms" to ms, "cpu" to used, "memory" to (memory ?: JSONObject.NULL), "out" to out?.path)))
		}
	}

	/** The benchmark's server has a certificate of its own. */
	private fun trust(certificate: String) {
		val keys = KeyStore.getInstance(KeyStore.getDefaultType()).apply {
			load(null)
			setCertificateEntry("bench", CertificateFactory.getInstance("X.509").generateCertificate(certificate.byteInputStream()))
		}
		val managers = TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm()).apply { init(keys) }.trustManagers
		SSLContext.setDefault(SSLContext.getInstance("TLS").apply { init(null, managers, null) })
	}

	private fun work(name: String, job: JSONObject, pool: Pool, dir: File): File? {
		fun link() = Link.parse(job.getString("link"))
		when(name) {
			"upload" -> FileSource(File(job.getString("file"))).use { Uploader(it, "film.mp4", File(dir, "journal"), pool, posting, times = times).upload() }
			"play" -> Reader(link(), pool, Runtime.getRuntime().maxMemory() / 3).use { reader ->
				val buf = ByteArray(65536)
				reader.open(0).use { while(it.read(buf, 0, buf.size) >= 0) { /* that is all */ } }
			}
			"heal" -> Care(link(), pool, posting, times).look(File(dir, "none"), { throw java.io.IOException() }, Long.MAX_VALUE, 0).let { check(it.restored == it.missing) { it.problem.orEmpty() } }
			"check" -> Care(link(), pool, null, times).look(File(dir, "none"), { throw java.io.IOException() }, samples = 0).let { check(it.missing == 0) }
			else -> return File(dir, "out").also { out -> FileTarget(out).use { check(Download(link(), it, File(dir, "journal"), pool, times).save().isEmpty()) } }
		}
		return null
	}
}
