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

fun computeMonotonicVersionCode(verName: String, propRaw: String?): Int {
    val propCode = propRaw?.trim()?.toIntOrNull() ?: 0
    val cleanVer = verName
        .trim()
        .removePrefix("v")
        .removePrefix("V")
        .split('-', '+')
        .firstOrNull()
        .orEmpty()
    val parts = cleanVer.split('.')
    val major = parts.getOrNull(0)?.toIntOrNull()?.coerceAtLeast(0) ?: 0
    val minor = parts.getOrNull(1)?.toIntOrNull()?.coerceAtLeast(0) ?: 0
    val patch = parts.getOrNull(2)?.toIntOrNull()?.coerceAtLeast(0) ?: 0
    val semverCode = major * 1_000_000 + minor * 1_000 + patch
    return maxOf(8, propCode, semverCode)
}

val resolvedVersionName: String =
    System.getenv("NT98_ANDROID_VERSION_NAME")?.trim()?.takeIf { it.isNotEmpty() }
        ?: tauriProperties.getProperty("tauri.android.versionName", "0.5.4")

val explicitEnvVersionCode: Int? =
    System.getenv("NT98_ANDROID_VERSION_CODE")?.trim()?.toIntOrNull()?.takeIf { it >= 8 }

val localKeystoreProps = Properties().apply {
    val propsPath = System.getenv("NT98_KEYSTORE_PROPS_PATH")?.trim()?.takeIf { it.isNotEmpty() }
        ?: "${System.getProperty("user.home")}/.nt98/nt98-release.properties"
    val f = File(propsPath)
    if (f.isFile) {
        runCatching { f.inputStream().use { load(it) } }
    }
}

val resolvedKeystorePath: String? =
    System.getenv("ANDROID_KEYSTORE_PATH")?.trim()?.takeIf { it.isNotEmpty() }
        ?: localKeystoreProps.getProperty("storeFile")?.trim()?.takeIf { it.isNotEmpty() }
        ?: "${System.getProperty("user.home")}/.nt98/nt98-release.keystore"

val resolvedKeystoreFile: File? = resolvedKeystorePath?.let { File(it) }?.takeIf { it.isFile }
val resolvedKeystorePassword: String? =
    System.getenv("ANDROID_KEYSTORE_PASSWORD")?.takeIf { it.isNotEmpty() }
        ?: localKeystoreProps.getProperty("storePassword")?.takeIf { it.isNotEmpty() }
val resolvedKeyAlias: String? =
    System.getenv("ANDROID_KEY_ALIAS")?.trim()?.takeIf { it.isNotEmpty() }
        ?: localKeystoreProps.getProperty("keyAlias")?.trim()?.takeIf { it.isNotEmpty() }
val resolvedKeyPassword: String? =
    System.getenv("ANDROID_KEY_PASSWORD")?.takeIf { it.isNotEmpty() }
        ?: localKeystoreProps.getProperty("keyPassword")?.takeIf { it.isNotEmpty() }
        ?: resolvedKeystorePassword

val hasDeterministicReleaseKey: Boolean =
    resolvedKeystoreFile != null &&
        !resolvedKeystorePassword.isNullOrEmpty() &&
        !resolvedKeyAlias.isNullOrEmpty() &&
        !resolvedKeyPassword.isNullOrEmpty()

android {
    compileSdk = 36
    ndkVersion = "27.2.12479018"
    namespace = "io.nt98.console"
    defaultConfig {
        manifestPlaceholders["usesCleartextTraffic"] = "false"
        applicationId = "io.nt98.console"
        minSdk = 29
        targetSdk = 35
        versionCode = explicitEnvVersionCode ?: computeMonotonicVersionCode(resolvedVersionName, tauriProperties.getProperty("tauri.android.versionCode", "5004"))
        versionName = tauriProperties.getProperty("tauri.android.versionName", "0.5.4").let { resolvedVersionName }
    }
    signingConfigs {
        if (hasDeterministicReleaseKey) {
            create("release") {
                storeFile = resolvedKeystoreFile
                storePassword = resolvedKeystorePassword
                keyAlias = resolvedKeyAlias
                keyPassword = resolvedKeyPassword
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
            if (hasDeterministicReleaseKey) {
                signingConfig = signingConfigs.getByName("release")
            }
            optimization {
                enable = true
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
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    buildFeatures {
        buildConfig = true
    }
}

kotlin {
    compilerOptions {
        jvmTarget = JvmTarget.JVM_17
    }
}

rust {
    rootDirRel = "../../../"
}

dependencies {
    implementation("androidx.core:core-ktx:1.15.0")
    implementation("androidx.webkit:webkit:1.12.1")
    implementation("androidx.appcompat:appcompat:1.7.0")
    implementation("androidx.activity:activity-ktx:1.9.3")
    implementation("com.google.android.material:material:1.12.0")
    implementation("androidx.lifecycle:lifecycle-process:2.8.7")
    testImplementation("junit:junit:4.13.2")
    androidTestImplementation("androidx.test.ext:junit:1.1.4")
    androidTestImplementation("androidx.test.espresso:espresso-core:3.5.0")
}

apply(from = file("tauri.build.gradle.kts"))
