# Keep JNI entry points called from Rust (nt98_console_lib) and NT98 foreground voice service.
-keepclasseswithmembernames class * { native <methods>; }
-keep class dev.nt98.console.Nt98VoiceForegroundService { *; }
-keep class dev.nt98.console.** { *; }
-keep class io.nt98.console.** { *; }
-keep class app.tauri.** { *; }
-dontwarn kotlin.**
