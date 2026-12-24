package com.uavmatrix.oxide

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import android.net.wifi.WifiManager
import android.os.Build
import android.os.Bundle
import android.view.WindowManager
import android.webkit.JavascriptInterface
import android.webkit.WebView
import androidx.activity.enableEdgeToEdge
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat

class MainActivity : TauriActivity() {
  // UDP telemetry and video sent to a broadcast or multicast address are
  // dropped by Wi-Fi power saving unless the app holds this lock.
  private var multicast: WifiManager.MulticastLock? = null

  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)
    // A ground station must not dim or lock while it is open.
    window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
    hideSystemBars()
    val wifi = applicationContext.getSystemService(Context.WIFI_SERVICE) as WifiManager
    multicast = wifi.createMulticastLock("mavcraft-mavlink").apply {
      setReferenceCounted(false)
    }
    askForLocalNetwork()
  }

  // From Android 17 the system drops all traffic with the local network, so
  // telemetry and video from a drone's Wi-Fi, until the user allows it. Asked
  // at every start until then; Android itself stops asking after two refusals.
  private fun askForLocalNetwork() {
    if (Build.VERSION.SDK_INT < 37) return
    if (checkSelfPermission(Manifest.permission.ACCESS_LOCAL_NETWORK) == PackageManager.PERMISSION_GRANTED) return
    requestPermissions(arrayOf(Manifest.permission.ACCESS_LOCAL_NETWORK), LOCAL_NETWORK_REQUEST)
  }

  // The page asks for the camera cutout here (src/lib/safeArea.ts): what the web view
  // tells it stays at the old side when the phone is turned over.
  override fun onWebViewCreate(webView: WebView) {
    webView.addJavascriptInterface(Screen(), "MavCraftScreen")
  }

  inner class Screen {
    /** The strips the cutout takes, in pixels: top, right, bottom, left. */
    @JavascriptInterface
    fun cutout(): String {
      val c = ViewCompat.getRootWindowInsets(window.decorView)?.getInsets(WindowInsetsCompat.Type.displayCutout())
      return if (c == null) "" else "${c.top},${c.right},${c.bottom},${c.left}"
    }
  }

  // The page asks for the camera cutout here (src/lib/safeArea.ts): what the web view
  // tells it stays at the old side when the phone is turned over.
  override fun onWebViewCreate(webView: WebView) {
    webView.addJavascriptInterface(Screen(), "MavCraftScreen")
  }

  inner class Screen {
    /** The strips the cutout takes, in pixels: top, right, bottom, left. */
    @JavascriptInterface
    fun cutout(): String {
      val c = ViewCompat.getRootWindowInsets(window.decorView)?.getInsets(WindowInsetsCompat.Type.displayCutout())
      return if (c == null) "" else "${c.top},${c.right},${c.bottom},${c.left}"
    }
  }

  override fun onResume() {
    super.onResume()
    multicast?.acquire()
    hideSystemBars()
  }

  override fun onPause() {
    multicast?.release()
    super.onPause()
  }

  override fun onWindowFocusChanged(hasFocus: Boolean) {
    super.onWindowFocusChanged(hasFocus)
    if (hasFocus) hideSystemBars()
  }

  // Full screen: status and navigation bars come back with a swipe from the edge.
  private fun hideSystemBars() {
    WindowCompat.setDecorFitsSystemWindows(window, false)
    val c = WindowInsetsControllerCompat(window, window.decorView)
    c.systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
    c.hide(WindowInsetsCompat.Type.systemBars())
  }

  private companion object {
    const val LOCAL_NETWORK_REQUEST = 37
  }
}
