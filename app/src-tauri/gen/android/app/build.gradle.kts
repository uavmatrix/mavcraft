import java.util.Properties
import org.jetbrains.kotlin.gradle.dsl.JvmTarget

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
    id("rust")
}

val tauriProperties = Properties().apply {
    val propFile = file("tauri.properties")
    if (propFile.exists()) {
        propFile.inputStream().use { load(it) }
    }
}

// Release signing: the CI writes keystore.properties (storeFile, storePassword,
// keyAlias, keyPassword) from secrets. Never commit it or the keystore.
val keystoreProperties = Properties().apply {
    val f = rootProject.file("keystore.properties")
    if (f.exists()) {
        f.inputStream().use { load(it) }
    }
}

// Users get the app from Google Play as com.uavmatrix.mavcraft (google-play.yml sets
// MAVCRAFT_GOOGLE_PLAY); that name is permanent. Test builds are com.uavmatrix.oxide, the
// name of the APK the Store offered until v0.2.36: Google signs the app on Google Play, so
// a test build of the same name could not be installed beside it or over it.
val googlePlay = providers.environmentVariable("MAVCRAFT_GOOGLE_PLAY").orNull == "true"

android {
    compileSdk = 37
    namespace = "com.uavmatrix.oxide"
    // The NDK that builds the Rust library also takes its symbols out for Google Play.
    // Its folder is named after its version. Gradle ignores an NDK of another version than this.
    if (googlePlay) System.getenv("NDK_HOME")?.let { ndkVersion = File(it).name }
    defaultConfig {
        // Drone cameras and bridges on the local network serve plain http (MJPEG, snapshots).
        manifestPlaceholders["usesCleartextTraffic"] = "true"
        applicationId = if (googlePlay) "com.uavmatrix.mavcraft" else "com.uavmatrix.oxide"
        minSdk = 29
        targetSdk = 37
        versionCode = tauriProperties.getProperty("tauri.android.versionCode", "1").toInt()
        versionName = tauriProperties.getProperty("tauri.android.versionName", "1.0")
    }
    signingConfigs {
        if (keystoreProperties.containsKey("storeFile")) {
            create("release") {
                storeFile = file(keystoreProperties.getProperty("storeFile"))
                storePassword = keystoreProperties.getProperty("storePassword")
                keyAlias = keystoreProperties.getProperty("keyAlias")
                keyPassword = keystoreProperties.getProperty("keyPassword")
            }
        }
    }
    // This counts for every build type, release too. With it Gradle leaves the symbols inside
    // the library, so the build for Google Play goes without. For the others Rust strips the
    // release library itself.
    if (!googlePlay) {
        packaging {
            jniLibs.keepDebugSymbols.add("*/arm64-v8a/*.so")
            jniLibs.keepDebugSymbols.add("*/armeabi-v7a/*.so")
            jniLibs.keepDebugSymbols.add("*/x86/*.so")
            jniLibs.keepDebugSymbols.add("*/x86_64/*.so")
        }
    }
    buildTypes {
        getByName("debug") {
            manifestPlaceholders["usesCleartextTraffic"] = "true"
            isDebuggable = true
            isJniDebuggable = true
            isMinifyEnabled = false
        }
        getByName("release") {
            signingConfigs.findByName("release")?.let { signingConfig = it }
            optimization {
               enable = true
            }
            // Google Play turns the addresses in a crash report into function names with
            // these. They travel beside the app in the bundle, not in what users download.
            if (googlePlay) {
                ndk { debugSymbolLevel = "SYMBOL_TABLE" }
            }
            proguardFiles(
                *fileTree(".") {
                  include("**/*.pro")
                  exclude("build/**")
                }.files.toTypedArray()
            )
        }
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_1_8
        targetCompatibility = JavaVersion.VERSION_1_8
    }
    buildFeatures {
        buildConfig = true
    }
}

kotlin {
    compilerOptions {
        jvmTarget = JvmTarget.JVM_1_8
    }
}

rust {
    rootDirRel = "../../../"
}

dependencies {
    implementation("androidx.webkit:webkit:1.14.0")
    implementation("androidx.appcompat:appcompat:1.7.1")
    implementation("androidx.activity:activity-ktx:1.10.1")
    implementation("com.google.android.material:material:1.12.0")
    implementation("androidx.lifecycle:lifecycle-process:2.10.0")
    testImplementation("junit:junit:4.13.2")
    androidTestImplementation("androidx.test.ext:junit:1.1.4")
    androidTestImplementation("androidx.test.espresso:espresso-core:3.5.0")
}

apply(from = file("tauri.build.gradle.kts"))
