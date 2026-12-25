package io.github.trafgals.dmid.core

import java.io.Closeable
import java.io.File
import java.nio.file.Files
import org.json.JSONObject

/** The mock news server of this repository, with [data] posted by the real uploader, or empty. */
class Mock(data: ByteArray? = null, options: String = "{}") : Closeable {
	/** For the files of a test. */
	val dir: File = Files.createTempDirectory("dmid-android").toFile()
	private lateinit var process: Process
	lateinit var link: Link
		private set
	val port: Int

	init {
		try {
			val file = data?.let { File(dir, "video.mp4").apply { writeBytes(it) } }
			process = ProcessBuilder(listOf("node", "src/test/node/server.js") + if(file == null) emptyList() else listOf(file.path, options))
				.redirectError(ProcessBuilder.Redirect.INHERIT).start()
			val hello = JSONObject(readLine())
			if(file != null) link = Link.parse(hello.getString("link"))
			port = hello.getInt("port")
		} catch(e: Throwable) {
			close()
			throw e
		}
	}

	/** Runs commands (see server.js) and returns how many of each request there were so far. */
	fun tell(vararg commands: Pair<String, Any?>): JSONObject = tellAll(mapOf(*commands)).single()
	/** The same for several at once. The answers are in the same order. */
	@Synchronized fun tellAll(vararg commands: Map<String, Any?>): List<JSONObject> {
		val text = commands.joinToString("") { c -> JSONObject(c.mapValues { it.value ?: JSONObject.NULL }).toString() + "\n" }
		process.outputStream.run { write(text.toByteArray()); flush() }
		return commands.map { JSONObject(readLine()) }
	}
	private fun readLine(): String {
		val line = java.io.ByteArrayOutputStream()
		while(true) {
			val c = process.inputStream.read()
			check(c >= 0) { "the mock server stopped" }
			if(c == '\n'.code) return line.toString("UTF-8")
			line.write(c)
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

/** Parts of an upload for the commands, under every number that they can have: "d0" is the first part of the file. */
fun articles(link: Link, vararg names: String): List<List<Any>> =
	names.flatMap { name -> (0 until MAX_ATTEMPTS).map { listOf(link.canonical(), name.take(1), name.drop(1).toInt(), it) } }
