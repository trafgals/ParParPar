// The protocol, without anything from Android, so that it can be tested on any computer.
plugins { kotlin("jvm") }

java {
	sourceCompatibility = JavaVersion.VERSION_11
	targetCompatibility = JavaVersion.VERSION_11
}
kotlin { compilerOptions { jvmTarget = org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_11 } }

dependencies {
	implementation("com.google.zxing:core:3.5.4") // QR codes; the app only gets the part of it that it uses
	compileOnly("org.json:json:20250517") // is part of Android
	testImplementation("junit:junit:4.13.2")
	testImplementation("org.json:json:20250517")
}
val testCertificate by tasks.registering(Exec::class) {
	val file = layout.buildDirectory.file("test-certificate.p12")
	outputs.file(file)
	doFirst { file.get().asFile.delete() }
	commandLine(System.getProperty("java.home") + "/bin/keytool", "-genkeypair", "-alias", "test", "-keyalg", "EC",
		"-dname", "CN=localhost", "-ext", "san=dns:localhost", "-validity", "3650", "-storetype", "PKCS12",
		"-storepass", "password", "-keystore", file.get().asFile.path)
}
// How fast it is on this computer. For the options see test/bench/dmid-bench.js: ./gradlew :core:bench -Poptions="--size=200M upload"
tasks.register<Exec>("bench") {
	val classes = sourceSets.test.get().runtimeClasspath
	dependsOn(classes)
	// As much memory as Android gives to an app that asks for more
	doFirst { commandLine(listOf("node", "../../test/bench/dmid-bench.js", "--with=\"${System.getProperty("java.home")}/bin/java\" -Xmx512m -cp \"${classes.asPath}\" io.github.trafgals.dmid.core.Bench") + (findProperty("options") as String? ?: "").split(" ").filter { it.isNotEmpty() }) }
}
tasks.test {
	dependsOn(testCertificate)
	systemProperty("javax.net.ssl.trustStore", layout.buildDirectory.file("test-certificate.p12").get().asFile.path)
	systemProperty("javax.net.ssl.trustStorePassword", "password")
	systemProperty("javax.net.ssl.trustStoreType", "PKCS12")
	// The tests start the real uploader and the mock news server from this repository.
	inputs.dir("../../lib/dmid") // also for its web page, which the app looks like
	inputs.dir("../../test/support")
	inputs.dir("src/test/node")
	inputs.file("../../test/fixtures/dmid-vectors.json")
	// Whether texts can be read on the glass depends on the app's colours.
	inputs.dir("../app/src/main/res/values")
	inputs.dir("../app/src/main/res/values-night")
	testLogging { events("passed", "failed", "skipped"); exceptionFormat = org.gradle.api.tasks.testing.logging.TestExceptionFormat.FULL }
}
