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

val googleAuthScheme: String = run {
    val envId = System.getenv("VIBES_GOOGLE_ANDROID_CLIENT_ID")?.trim().orEmpty()
    val rawFileId = if (envId.isNotEmpty()) {
        envId
    } else {
        val localCfgFile = file("../../../google-oauth.local.json")
        val templateCfgFile = file("../../../google-oauth.json")
        val cfgFile = if (localCfgFile.exists()) localCfgFile else templateCfgFile
        if (cfgFile.exists()) {
            val match = Regex("\"android_client_id\"\\s*:\\s*\"([^\"]*)\"").find(cfgFile.readText())
            match?.groupValues?.getOrNull(1)?.trim().orEmpty()
        } else {
            ""
        }
    }
    if (rawFileId.isNotEmpty() && !rawFileId.startsWith("YOUR_") && !rawFileId.contains("PLACEHOLDER") && !rawFileId.contains("REPLACE_ME")) {
        val prefix = rawFileId.removeSuffix(".apps.googleusercontent.com")
        "com.googleusercontent.apps.$prefix"
    } else {
        "com.vibes.music.oauth"
    }
}

android {
    compileSdk = 35
    namespace = "com.vibes.music"
    defaultConfig {
        manifestPlaceholders["usesCleartextTraffic"] = "true"
        manifestPlaceholders["googleAuthScheme"] = googleAuthScheme
        applicationId = "com.vibes.music"
        minSdk = 24
        targetSdk = 35
        versionCode = tauriProperties.getProperty("tauri.android.versionCode", "1").toInt()
        versionName = tauriProperties.getProperty("tauri.android.versionName", "1.0")
    }
    signingConfigs {
        create("release") {
            val keyFile = file("release.keystore")
            if (keyFile.exists()) {
                storeFile = keyFile
                storePassword = "vibespassword"
                keyAlias = "vibes"
                keyPassword = "vibespassword"
                enableV1Signing = true
                enableV2Signing = true
                enableV3Signing = true
            }
        }
    }
    buildTypes {
        getByName("debug") {
            manifestPlaceholders["usesCleartextTraffic"] = "true"
            isDebuggable = true
            isJniDebuggable = true
            isMinifyEnabled = false
            packaging {
                jniLibs.keepDebugSymbols.add("*/arm64-v8a/*.so")
                jniLibs.keepDebugSymbols.add("*/armeabi-v7a/*.so")
                jniLibs.keepDebugSymbols.add("*/x86/*.so")
                jniLibs.keepDebugSymbols.add("*/x86_64/*.so")
            }
        }
        getByName("release") {
            manifestPlaceholders["usesCleartextTraffic"] = "true"
            isMinifyEnabled = false
            val keyFile = file("release.keystore")
            if (keyFile.exists()) {
                signingConfig = signingConfigs.getByName("release")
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
    lint {
        abortOnError = false
        checkReleaseBuilds = false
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
    implementation("androidx.credentials:credentials:1.3.0")
    implementation("androidx.credentials:credentials-play-services-auth:1.3.0")
    implementation("com.google.android.libraries.identity.googleid:googleid:1.1.1")
    implementation("com.google.android.gms:play-services-auth:21.2.0")
    implementation("androidx.browser:browser:1.8.0")
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.8.1")
    testImplementation("junit:junit:4.13.2")
    androidTestImplementation("androidx.test.ext:junit:1.1.4")
    androidTestImplementation("androidx.test.espresso:espresso-core:3.5.0")
}

apply(from = file("tauri.build.gradle.kts"))
