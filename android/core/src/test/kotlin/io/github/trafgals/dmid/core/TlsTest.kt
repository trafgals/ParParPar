package io.github.trafgals.dmid.core

import java.io.File
import java.security.KeyStore
import javax.net.ssl.KeyManagerFactory
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLServerSocket
import kotlin.concurrent.thread
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

/** The password must only go to the server that was asked for. build.gradle.kts makes this JVM trust the test certificate. */
class TlsTest {
	private val seen = StringBuffer()
	private val server: SSLServerSocket = run {
		val password = "password".toCharArray()
		val store = KeyStore.getInstance(File(System.getProperty("javax.net.ssl.trustStore")), password)
		val keys = KeyManagerFactory.getInstance(KeyManagerFactory.getDefaultAlgorithm()).apply { init(store, password) }
		SSLContext.getInstance("TLS").run {
			init(keys.keyManagers, null, null)
			serverSocketFactory.createServerSocket(0) as SSLServerSocket
		}
	}

	init {
		thread(isDaemon = true) {
			while(true) {
				val s = server.accept()
				thread(isDaemon = true) {
					try {
						val out = s.getOutputStream()
						out.write("200 hello\r\n".toByteArray())
						for(line in s.getInputStream().bufferedReader().lineSequence()) {
							seen.append(line).append('\n')
							out.write((if("USER" in line) "381 go on\r\n" else if("PASS" in line) "281 welcome\r\n" else "430 no\r\n").toByteArray())
						}
					} catch(e: java.io.IOException) { /* refused by the client */ }
				}
			}
		}
	}

	@Test(timeout = 20000) fun theCertificateMustBelongToTheServer() {
		// The certificate is for localhost, not for this address.
		val e = assertThrows(NntpException::class.java) {
			Pool(Server("127.0.0.1", server.localPort, true, "me", "secret", 1)).use { it.check() }
		}
		assertTrue(e.message, e.kind == NntpException.Kind.NETWORK)
		assertTrue(seen.toString(), seen.isEmpty())
		Pool(Server("localhost", server.localPort, true, "me", "secret", 1)).use { it.check() }
		assertTrue("PASS secret" in seen)
	}
}
