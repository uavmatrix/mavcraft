# Add project specific ProGuard rules here.
# You can control the set of applied configuration files using the
# proguardFiles setting in build.gradle.
#
# For more details, see
#   http://developer.android.com/guide/developing/tools/proguard.html

# If your project uses WebView with JS, uncomment the following
# and specify the fully qualified class name to the JavaScript interface
# class:
#-keepclassmembers class fqcn.of.javascript.interface.for.webview {
#   public *;
#}

# Uncomment this to preserve the line number information for
# debugging stack traces.
#-keepattributes SourceFile,LineNumberTable

# If you keep the line number information, uncomment this to
# hide the original source file name.
#-renamesourcefileattribute SourceFile
# Tauri reads plugin permissions (e.g. the barcode scanner's "camera" alias)
# from the @TauriPlugin annotation at run time. R8 drops annotations unless
# told to keep them; without this, requesting the camera permission never
# answers and scanning fails in release builds (debug builds were fine).
-keepattributes RuntimeVisibleAnnotations,RuntimeVisibleParameterAnnotations,AnnotationDefault
-keep @interface app.tauri.annotation.** { *; }

# The QR scanner's ML Kit finds its parts through registrars created by
# reflection. R8 removed their constructors ("NoSuchMethodException
# ...BarcodeRegistrar.<init>"), so the scanner had nothing to decode with.
-keep class * implements com.google.firebase.components.ComponentRegistrar { <init>(); }
-keep class com.google.mlkit.** { *; }

# The page calls MavCraftScreen (MainActivity.kt) by name.
-keepclassmembers class com.uavmatrix.oxide.MainActivity$Screen { @android.webkit.JavascriptInterface <methods>; }
