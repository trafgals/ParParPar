plugins {
	id("com.android.application")
	kotlin("android")
}

android {
	namespace = "io.github.trafgals.dmid"
	compileSdk = 36
	defaultConfig {
		applicationId = "io.github.trafgals.dmid"
		minSdk = 26
		targetSdk = 36
		versionCode = 5
		versionName = "2.0"
	}
	// The key is never part of the repository. Without one, the result is signed with the
	// debug key of this computer, which is fine for trying it out. See README.md.
	val keystore = System.getenv("DMID_KEYSTORE")
	signingConfigs {
		if(keystore != null) create("own") {
			storeFile = file(keystore)
			storePassword = System.getenv("DMID_KEYSTORE_PASSWORD")
			keyAlias = System.getenv("DMID_KEY_ALIAS") ?: "dmid"
			keyPassword = System.getenv("DMID_KEYSTORE_PASSWORD")
		}
	}
	buildTypes {
		release {
			isMinifyEnabled = true
			isShrinkResources = true
			proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "rules.pro")
			signingConfig = signingConfigs.findByName("own") ?: signingConfigs.getByName("debug")
		}
	}
	compileOptions {
		sourceCompatibility = JavaVersion.VERSION_11
		targetCompatibility = JavaVersion.VERSION_11
	}
	dependenciesInfo { includeInApk = false }
	lint {
		warningsAsErrors = true
		// Newer versions appear all the time and must not break the build.
		disable += setOf("GradleDependency", "NewerVersionAvailable", "AndroidGradlePluginVersion", "OldTargetApi", "MergeRootFrame")
	}
}
kotlin { compilerOptions { jvmTarget = org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_11 } }

dependencies {
	implementation(project(":core"))
	implementation("androidx.core:core-ktx:1.16.0")
	implementation("androidx.media3:media3-exoplayer:1.11.2")
	implementation("androidx.media3:media3-ui:1.11.2")
	implementation("androidx.media3:media3-transformer:1.11.2")
	implementation("androidx.media3:media3-effect:1.11.2")
	implementation("androidx.media3:media3-muxer:1.11.2")
	implementation("androidx.media3:media3-inspector:1.11.2")
	implementation("androidx.recyclerview:recyclerview:1.3.0")
}
