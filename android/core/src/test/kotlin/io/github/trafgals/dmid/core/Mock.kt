package io.github.trafgals.dmid.core

import java.io.Closeable
import java.io.File
import java.nio.file.Files
import org.json.JSONObject

/** The real uploader and the mock news server of this repository, with [data] posted. */
class Mock(data: ByteArray, options: String) : Closeable {
	private val dir = Files.createTempDirectory("dmid-android").toFile()
	private lateinit var process: Process
	val link: Link
	val port: Int

	init {
		try {
			val file = File(dir, "video.mp4").apply { writeBytes(data) }
			process = ProcessBuilder("node", "src/test/node/server.js", file.path, options)
				.redirectError(ProcessBuilder.Redirect.INHERIT).start()
			val hello = JSONObject(readLine())
			link = Link.parse(hello.getString("link"))
			port = hello.getInt("port")
		} catch(e: Throwable) {
			close()
			throw e
		}
	}

	/** Runs commands (see server.js) and returns how many of each request there were so far. */
	fun tell(vararg commands: Pair<String, Any?>): JSONObject {
		process.outputStream.run { write((JSONObject(mapOf(*commands)).toString() + "\n").toByteArray()); flush() }
		return JSONObject(readLine())
	}
	private fun readLine(): String {
		val line = StringBuilder()
		while(true) {
			val c = process.inputStream.read()
			check(c >= 0) { "the mock server stopped" }
			if(c == '\n'.code) return line.toString()
			line.append(c.toChar())
		}
	}

	fun server(connections: Int = 4, pass: String = "p\u00e4ss word") = Server("127.0.0.1", port, false, "user", pass, connections)

	override fun close() {
		if(::process.isInitialized) {
			process.destroy()
			process.waitFor()
		}
		dir.deleteRecursively()
	}
}
