package io.nt98.console

import android.Manifest
import android.annotation.SuppressLint
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.ApplicationInfo
import android.content.pm.PackageManager
import android.graphics.Color
import android.media.AudioDeviceInfo
import android.media.AudioManager
import android.os.Build
import android.os.Bundle
import android.view.View
import android.webkit.JavascriptInterface
import android.webkit.WebView
import androidx.activity.SystemBarStyle
import androidx.activity.enableEdgeToEdge
import androidx.annotation.Keep
import androidx.core.app.ActivityCompat
import androidx.core.app.NotificationCompat
import androidx.core.content.ContextCompat
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import dev.nt98.console.Nt98VoiceForegroundService
import org.json.JSONArray

class MainActivity : TauriActivity() {
  @Volatile
  private var callActive: Boolean = false

  @Volatile
  private var preferredAudioRoute: String = ROUTE_SPEAKER

  private var appWebView: WebView? = null

  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge(
      statusBarStyle = SystemBarStyle.dark(Color.BLACK),
      navigationBarStyle = SystemBarStyle.dark(Color.BLACK)
    )
    window.decorView.setBackgroundColor(Color.BLACK)
    super.onCreate(savedInstanceState)

    val content = findViewById<View>(android.R.id.content)
    content.setBackgroundColor(Color.BLACK)
    ViewCompat.setOnApplyWindowInsetsListener(content) { v, insets ->
      val bars = insets.getInsets(
        WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout()
      )
      val ime = insets.getInsets(WindowInsetsCompat.Type.ime())
      v.setPadding(bars.left, bars.top, bars.right, maxOf(bars.bottom, ime.bottom))
      WindowInsetsCompat.CONSUMED
    }
    ViewCompat.requestApplyInsets(content)
    ensureAlertNotificationChannels()
  }

  @SuppressLint("JavascriptInterface")
  override fun onWebViewCreate(webView: WebView) {
    super.onWebViewCreate(webView)
    appWebView = webView
    webView.setBackgroundColor(Color.BLACK)
    webView.settings.mediaPlaybackRequiresUserGesture = false

    val isDebugBuild = BuildConfig.DEBUG ||
      (applicationInfo.flags and ApplicationInfo.FLAG_DEBUGGABLE) != 0
    if (isDebugBuild) {
      WebView.setWebContentsDebuggingEnabled(true)
    }

    webView.addJavascriptInterface(Nt98AndroidBridge(this), "__NT98_ANDROID__")

    findViewById<View?>(android.R.id.content)?.let { content ->
      ViewCompat.requestApplyInsets(content)
    }
  }

  override fun onPause() {
    super.onPause()
    // Keep WebRTC RTP, AudioWorklet, and ICE timers alive when backgrounded or screen-off during a call.
    if (callActive) {
      appWebView?.let { wv ->
        wv.onResume()
        wv.resumeTimers()
      }
    }
  }

  override fun onDestroy() {
    if (isFinishing && callActive) {
      updateCallActiveState(false, "")
    }
    appWebView = null
    super.onDestroy()
  }

  internal fun isCallCurrentlyActive(): Boolean = callActive

  internal fun updateCallActiveState(active: Boolean, title: String) {
    callActive = active
    val audioManager = getSystemService(Context.AUDIO_SERVICE) as? AudioManager

    if (active) {
      runCatching {
        audioManager?.mode = AudioManager.MODE_IN_COMMUNICATION
      }
      applyAudioRouteInternal(preferredAudioRoute)
      val cleanTitle = title.trim().ifEmpty { "NT98 E2EE Call" }
      Nt98VoiceForegroundService.start(this, cleanTitle)
      runOnUiThread {
        appWebView?.let { wv ->
          wv.onResume()
          wv.resumeTimers()
        }
      }
    } else {
      Nt98VoiceForegroundService.stop(this)
      audioManager?.let { am ->
        runCatching {
          if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            am.clearCommunicationDevice()
          } else {
            @Suppress("DEPRECATION")
            am.stopBluetoothSco()
            @Suppress("DEPRECATION")
            am.isBluetoothScoOn = false
            @Suppress("DEPRECATION")
            am.isSpeakerphoneOn = false
          }
          am.mode = AudioManager.MODE_NORMAL
        }
      }
    }
  }

  internal fun queryAvailableAudioRoutes(): List<String> {
    val audioManager = getSystemService(Context.AUDIO_SERVICE) as? AudioManager
      ?: return listOf(ROUTE_SPEAKER)

    var hasSpeaker = false
    var hasEarpiece = false
    var hasBluetooth = false

    runCatching {
      val devices: List<AudioDeviceInfo> = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
        audioManager.availableCommunicationDevices
      } else {
        audioManager.getDevices(AudioManager.GET_DEVICES_OUTPUTS).toList()
      }
      for (dev in devices) {
        when (dev.type) {
          AudioDeviceInfo.TYPE_BUILTIN_SPEAKER -> hasSpeaker = true
          AudioDeviceInfo.TYPE_BUILTIN_EARPIECE,
          AudioDeviceInfo.TYPE_WIRED_HEADSET,
          AudioDeviceInfo.TYPE_WIRED_HEADPHONES,
          AudioDeviceInfo.TYPE_USB_HEADSET -> hasEarpiece = true
          AudioDeviceInfo.TYPE_BLUETOOTH_SCO,
          AudioDeviceInfo.TYPE_BLUETOOTH_A2DP,
          AudioDeviceInfo.TYPE_BLE_HEADSET,
          AudioDeviceInfo.TYPE_BLE_SPEAKER -> hasBluetooth = true
        }
      }
    }

    val routes = mutableListOf<String>()
    if (hasSpeaker || routes.isEmpty()) routes.add(ROUTE_SPEAKER)
    if (hasEarpiece) routes.add(ROUTE_EARPIECE)
    if (hasBluetooth) routes.add(ROUTE_BLUETOOTH)
    return routes
  }

  internal fun queryCurrentAudioRoute(): String {
    val audioManager = getSystemService(Context.AUDIO_SERVICE) as? AudioManager
      ?: return preferredAudioRoute

    runCatching {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
        when (audioManager.communicationDevice?.type) {
          AudioDeviceInfo.TYPE_BUILTIN_SPEAKER -> return ROUTE_SPEAKER
          AudioDeviceInfo.TYPE_BUILTIN_EARPIECE,
          AudioDeviceInfo.TYPE_WIRED_HEADSET,
          AudioDeviceInfo.TYPE_WIRED_HEADPHONES,
          AudioDeviceInfo.TYPE_USB_HEADSET -> return ROUTE_EARPIECE
          AudioDeviceInfo.TYPE_BLUETOOTH_SCO,
          AudioDeviceInfo.TYPE_BLE_HEADSET,
          AudioDeviceInfo.TYPE_BLE_SPEAKER -> return ROUTE_BLUETOOTH
        }
      } else {
        @Suppress("DEPRECATION")
        if (audioManager.isBluetoothScoOn) return ROUTE_BLUETOOTH
        @Suppress("DEPRECATION")
        return if (audioManager.isSpeakerphoneOn) ROUTE_SPEAKER else ROUTE_EARPIECE
      }
    }
    return preferredAudioRoute
  }

  internal fun applyAudioRouteInternal(requestedRoute: String): String {
    val target = when (requestedRoute.trim().lowercase()) {
      ROUTE_EARPIECE -> ROUTE_EARPIECE
      ROUTE_BLUETOOTH -> ROUTE_BLUETOOTH
      else -> ROUTE_SPEAKER
    }
    val audioManager = getSystemService(Context.AUDIO_SERVICE) as? AudioManager
    if (audioManager == null) {
      preferredAudioRoute = target
      return preferredAudioRoute
    }

    runCatching {
      if (callActive && audioManager.mode != AudioManager.MODE_IN_COMMUNICATION) {
        audioManager.mode = AudioManager.MODE_IN_COMMUNICATION
      }

      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
        val devices = audioManager.availableCommunicationDevices
        val chosen = when (target) {
          ROUTE_BLUETOOTH -> devices.firstOrNull {
            it.type == AudioDeviceInfo.TYPE_BLUETOOTH_SCO ||
              it.type == AudioDeviceInfo.TYPE_BLE_HEADSET ||
              it.type == AudioDeviceInfo.TYPE_BLE_SPEAKER
          }
          ROUTE_EARPIECE -> devices.firstOrNull {
            it.type == AudioDeviceInfo.TYPE_WIRED_HEADSET ||
              it.type == AudioDeviceInfo.TYPE_WIRED_HEADPHONES ||
              it.type == AudioDeviceInfo.TYPE_USB_HEADSET ||
              it.type == AudioDeviceInfo.TYPE_BUILTIN_EARPIECE
          }
          else -> devices.firstOrNull {
            it.type == AudioDeviceInfo.TYPE_BUILTIN_SPEAKER
          }
        }
        val applied = chosen?.let { audioManager.setCommunicationDevice(it) } ?: false
        if (applied) {
          preferredAudioRoute = target
          return preferredAudioRoute
        }
      }

      // Fallback for API 29-30 or emulator virtual audio HALs without communicationDevice entries.
      when (target) {
        ROUTE_BLUETOOTH -> {
          @Suppress("DEPRECATION")
          audioManager.isSpeakerphoneOn = false
          @Suppress("DEPRECATION")
          audioManager.startBluetoothSco()
          @Suppress("DEPRECATION")
          audioManager.isBluetoothScoOn = true
        }
        ROUTE_EARPIECE -> {
          @Suppress("DEPRECATION")
          audioManager.stopBluetoothSco()
          @Suppress("DEPRECATION")
          audioManager.isBluetoothScoOn = false
          @Suppress("DEPRECATION")
          audioManager.isSpeakerphoneOn = false
        }
        else -> {
          @Suppress("DEPRECATION")
          audioManager.stopBluetoothSco()
          @Suppress("DEPRECATION")
          audioManager.isBluetoothScoOn = false
          @Suppress("DEPRECATION")
          audioManager.isSpeakerphoneOn = true
        }
      }
      preferredAudioRoute = target
    }

    return preferredAudioRoute
  }

  @Keep
  class Nt98AndroidBridge(private val activity: MainActivity) {
    @Keep
    @JavascriptInterface
    fun setCallActive(active: Boolean, title: String?) {
      activity.updateCallActiveState(active, title ?: "NT98 E2EE Call")
    }

    @Keep
    @JavascriptInterface
    fun setCallActive(active: Boolean) {
      activity.updateCallActiveState(active, "NT98 E2EE Call")
    }

    @Keep
    @JavascriptInterface
    fun isCallActive(): Boolean = activity.isCallCurrentlyActive()

    @Keep
    @JavascriptInterface
    fun listAudioRoutes(): String {
      val arr = JSONArray()
      for (r in activity.queryAvailableAudioRoutes()) {
        arr.put(r)
      }
      return arr.toString()
    }

    @Keep
    @JavascriptInterface
    fun getAudioRoute(): String = activity.queryCurrentAudioRoute()

    @Keep
    @JavascriptInterface
    fun setAudioRoute(route: String): String = activity.applyAudioRouteInternal(route)

    @Keep
    @JavascriptInterface
    fun requestNotificationPermission(): Boolean = activity.requestPostNotificationsIfNeeded()

    @Keep
    @JavascriptInterface
    fun postNotification(tag: String?, title: String?, body: String?, category: String?) {
      activity.postAlertNotificationInternal(
        tag ?: "nt98-alert",
        title ?: "AGORA98",
        body ?: "",
        category ?: "message"
      )
    }

    @Keep
    @JavascriptInterface
    fun cancelNotification(tag: String?) {
      activity.cancelAlertNotificationInternal(tag ?: "nt98-alert")
    }
  }

  internal fun ensureAlertNotificationChannels() {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
    val nm = getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return
    runCatching {
      val msgChannel = NotificationChannel(
        CHANNEL_MESSAGES,
        "Encrypted Messages & Friend Requests",
        NotificationManager.IMPORTANCE_HIGH
      ).apply {
        description = "Alerts for new end-to-end encrypted messages and friend requests"
      }
      val callChannel = NotificationChannel(
        CHANNEL_CALLS,
        "Incoming Encrypted Calls",
        NotificationManager.IMPORTANCE_HIGH
      ).apply {
        description = "Alerts for incoming 1-on-1 encrypted voice and video calls"
      }
      nm.createNotificationChannel(msgChannel)
      nm.createNotificationChannel(callChannel)
    }
  }

  internal fun requestPostNotificationsIfNeeded(): Boolean {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return true
    val granted = ContextCompat.checkSelfPermission(
      this,
      Manifest.permission.POST_NOTIFICATIONS
    ) == PackageManager.PERMISSION_GRANTED
    if (!granted) {
      runOnUiThread {
        runCatching {
          ActivityCompat.requestPermissions(
            this,
            arrayOf(Manifest.permission.POST_NOTIFICATIONS),
            REQ_POST_NOTIFICATIONS
          )
        }
      }
    }
    return granted
  }

  internal fun postAlertNotificationInternal(
    tag: String,
    title: String,
    body: String,
    category: String
  ) {
    ensureAlertNotificationChannels()
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
      val granted = ContextCompat.checkSelfPermission(
        this,
        Manifest.permission.POST_NOTIFICATIONS
      ) == PackageManager.PERMISSION_GRANTED
      if (!granted) return
    }
    val nm = getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return
    runCatching {
      val openIntent = Intent(this, MainActivity::class.java).apply {
        flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
      }
      val pendingFlags = PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
      val pending = PendingIntent.getActivity(this, tag.hashCode(), openIntent, pendingFlags)
      val isCall = category.trim().lowercase() == "call"
      val channelId = if (isCall) CHANNEL_CALLS else CHANNEL_MESSAGES
      val notif = NotificationCompat.Builder(this, channelId)
        .setSmallIcon(android.R.drawable.stat_notify_chat)
        .setContentTitle(title.take(96))
        .setContentText(body.take(240))
        .setPriority(NotificationCompat.PRIORITY_HIGH)
        .setCategory(
          if (isCall) NotificationCompat.CATEGORY_CALL else NotificationCompat.CATEGORY_MESSAGE
        )
        .setAutoCancel(true)
        .setContentIntent(pending)
        .build()
      nm.notify(tag, ALERT_NOTIFICATION_ID, notif)
    }
  }

  internal fun cancelAlertNotificationInternal(tag: String) {
    val nm = getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return
    runCatching {
      nm.cancel(tag, ALERT_NOTIFICATION_ID)
    }
  }

  companion object {
    const val ROUTE_SPEAKER = "speaker"
    const val ROUTE_EARPIECE = "earpiece"
    const val ROUTE_BLUETOOTH = "bluetooth"
    private const val CHANNEL_MESSAGES = "nt98_e2ee_messages"
    private const val CHANNEL_CALLS = "nt98_e2ee_calls"
    private const val ALERT_NOTIFICATION_ID = 9802
    private const val REQ_POST_NOTIFICATIONS = 9810
  }
}
