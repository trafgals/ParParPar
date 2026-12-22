pluginManagement {
	repositories {
		google()
		// Google's copy of Maven Central, which itself often answers "too many requests".
		maven("https://maven-central.storage-download.googleapis.com/maven2/")
		mavenCentral()
		gradlePluginPortal()
	}
}
dependencyResolutionManagement {
	repositories {
		google()
		// Google's copy of Maven Central, which itself often answers "too many requests".
		maven("https://maven-central.storage-download.googleapis.com/maven2/")
		mavenCentral()
	}
}
rootProject.name = "dmid-android"
include(":core", ":app")
