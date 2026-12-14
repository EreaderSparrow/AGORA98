package io.nt98.console

import android.Manifest
import android.annotation.SuppressLint
import android.app.Activity
import android.app.ActivityManager
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.ContentResolver
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.ApplicationInfo
import android.content.pm.PackageInfo
import android.content.pm.PackageManager
import android.graphics.Color
import android.graphics.PixelFormat
import android.hardware.display.DisplayManager
import android.hardware.display.VirtualDisplay
import android.media.AudioAttributes
import android.media.AudioDeviceCallback
import android.media.AudioDeviceInfo
import android.media.AudioFocusRequest
import android.media.AudioFormat
import android.media.AudioManager
import android.media.AudioPlaybackCaptureConfiguration
import android.media.AudioRecord
import android.media.ImageReader
import android.media.Ringtone
import android.media.RingtoneManager
import android.media.projection.MediaProjection
import android.media.projection.MediaProjectionManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Environment
import android.os.Handler
import android.os.HandlerThread
import android.os.ParcelFileDescriptor
import android.os.Process
import android.os.SystemClock
import android.provider.MediaStore
import android.provider.Settings
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.system.Os
import android.util.Base64
import android.util.Log
import android.view.View
import android.webkit.JavascriptInterface
import android.webkit.WebView
import androidx.activity.OnBackPressedCallback
import androidx.activity.SystemBarStyle
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.ActivityResultLauncher
import androidx.activity.result.contract.ActivityResultContracts
import androidx.annotation.Keep
import androidx.core.app.ActivityCompat
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import androidx.core.content.FileProvider
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import dev.nt98.console.Nt98VoiceForegroundService
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.io.OutputStream
import java.io.RandomAccessFile
import java.net.HttpURLConnection
import java.net.URL
import java.nio.charset.StandardCharsets
import java.security.KeyStore
import java.security.MessageDigest
import java.util.Locale
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

class MainActivity : TauriActivity() {
  @Volatile
  private var callActive: Boolean = false

  @Volatile
  private var activeCallTitle: String = "NT98 E2EE Call"

  @Volatile
  private var pendingVoiceFgsUpgradeOnMicGrant: Boolean = false

  @Volatile
  private var callRinging: Boolean = false

  @Volatile
  private var ringingCallerHandle: String = ""

  private val ringtoneLock = Any()

  @Volatile
  private var activeRingtone: Ringtone? = null

  @Volatile
  private var preferredAudioRoute: String = ROUTE_SPEAKER

  @Volatile
  private var pendingAudioRouteAfterBtGrant: String? = null

  private val callActionLock = Any()
  private val callActionSeq = AtomicLong(0L)

  @Volatile
  private var pendingCallActionJson: String? = null

  @Volatile
  private var appWebView: WebView? = null

  private var activeAudioFocusRequest: AudioFocusRequest? = null
  private var audioDeviceCallback: AudioDeviceCallback? = null
  // Stored as Any? to avoid API < 31 class verification failures for AudioManager.OnCommunicationDeviceChangedListener
  private var commDeviceListener: Any? = null

  @Volatile
  private var enforcingAudioRoute: Boolean = false

  @Volatile
  private var lastAudioRouteEnforceMs: Long = 0L

  private var callActionReceiver: BroadcastReceiver? = null

  private var lastImeOpen: Boolean = false
  private var lastImeHeightPx: Int = 0

  private val vaultLock = Any()
  private val pendingInstallLock = Any()
  private val otaExecutor = Executors.newSingleThreadExecutor()
  private val p2pTargets = ConcurrentHashMap<String, P2pMediaStoreTarget>()

  private class P2pMediaStoreTarget(
    val targetId: String,
    val transferId: String,
    val fileName: String,
    val expectedBytes: Long,
    val mediaUri: Uri?,
    val fallbackFile: File?,
    val pfd: ParcelFileDescriptor?,
    val fallbackRaf: RandomAccessFile?,
    val outStream: OutputStream?,
    var writtenBytes: Long = 0L,
    var maxWrittenEnd: Long = 0L,
    val seenChunks: HashSet<Int> = HashSet()
  )

  @Volatile
  private var otaInProgress: Boolean = false

  @Volatile
  private var pendingInstallApkFile: File? = null

  @Volatile
  private var pendingInstallVerifiedSha: Boolean = false

  @Volatile
  private var lastPendingInstallInvokeRealtimeMs: Long = 0L

  @Volatile
  private var awaitingUnknownSourcesGrant: Boolean = false

  @Volatile
  private var lastOtaStatusJson: String = """{"phase":"idle"}"""

  /* ========================================================================
     Native MediaProjection + AudioPlaybackCapture (Echo-Excluded) State
     ======================================================================== */

  private data class PendingScreenCaptureRequest(
    val sessionId: String,
    val width: Int,
    val height: Int,
    val fps: Int,
    val captureAudio: Boolean,
    val dpi: Int
  )

  private class PcmRingBuffer(private val capacityBytes: Int) {
    private val buf = ByteArray(capacityBytes)
    private var head: Int = 0
    private var size: Int = 0

    @Synchronized
    fun write(src: ByteArray, length: Int) {
      val alignedLen = length and 3.inv()
      if (alignedLen <= 0) return
      if (alignedLen >= capacityBytes) {
        val srcStart = alignedLen - capacityBytes
        System.arraycopy(src, srcStart, buf, 0, capacityBytes)
        head = 0
        size = capacityBytes
        return
      }
      val overflow = (size + alignedLen) - capacityBytes
      if (overflow > 0) {
        // Keep stereo 16-bit 4-byte frame alignment when dropping oldest samples.
        val drop = (overflow + 3) and 3.inv()
        head = (head + drop) % capacityBytes
        size = (size - drop).coerceAtLeast(0)
      }
      val writePos = (head + size) % capacityBytes
      val firstPart = minOf(alignedLen, capacityBytes - writePos)
      System.arraycopy(src, 0, buf, writePos, firstPart)
      val remaining = alignedLen - firstPart
      if (remaining > 0) {
        System.arraycopy(src, firstPart, buf, 0, remaining)
      }
      size += alignedLen
    }

    @Synchronized
    fun drain(): ByteArray {
      val alignedCount = size and 3.inv()
      if (alignedCount <= 0) return EMPTY_BYTES
      val out = ByteArray(alignedCount)
      val firstPart = minOf(alignedCount, capacityBytes - head)
      System.arraycopy(buf, head, out, 0, firstPart)
      val remaining = alignedCount - firstPart
      if (remaining > 0) {
        System.arraycopy(buf, 0, out, firstPart, remaining)
      }
      head = (head + alignedCount) % capacityBytes
      size -= alignedCount
      return out
    }

    @Synchronized
    fun clear() {
      head = 0
      size = 0
    }
  }

  private val captureLifecycleLock = Any()
  private val captureFrameLock = Any()
  private val captureSessionSeq = AtomicLong(0L)
  private val capturePcmRing = PcmRingBuffer(CAPTURE_AUDIO_RING_BYTES)
  private val audioCaptureRunning = AtomicBoolean(false)

  @Volatile
  private var pendingScreenCaptureRequest: PendingScreenCaptureRequest? = null

  @Volatile
  private var nativeScreenCaptureActive: Boolean = false

  @Volatile
  private var activeCaptureSessionId: String? = null

  @Volatile
  private var activeCaptureWidth: Int = 0

  @Volatile
  private var activeCaptureHeight: Int = 0

  @Volatile
  private var activeCaptureFps: Int = 30

  @Volatile
  private var activeCaptureAudioEnabled: Boolean = false

  private var activeMediaProjection: MediaProjection? = null
  private var activeMediaProjectionCallback: MediaProjection.Callback? = null
  private var activeVirtualDisplay: VirtualDisplay? = null
  private var activeImageReader: ImageReader? = null
  private var captureHandlerThread: HandlerThread? = null
  private var captureHandler: Handler? = null
  private var activeAudioRecord: AudioRecord? = null
  private var audioCaptureThread: Thread? = null

  // Pre-allocated double buffers & 64x64 tile-delta hashes (freed immediately on stop)
  private var captureWriteBuffer: ByteArray? = null
  private var captureReadyBuffer: ByteArray? = null
  private var captureReadyByteLen: Int = 0
  private var captureLatestFrameSeq: Long = 0L
  private var captureLatestDirtyRatioBp: Int = 0
  private var captureSkippedStaticFrames: Long = 0L
  private var captureLatestCpuUs: Long = 0L
  private var capturePrevTileHashes: LongArray? = null
  private var captureCurrTileHashes: LongArray? = null
  private var captureHasPrevFrame: Boolean = false
  private var captureLastAcceptedFrameNs: Long = 0L
  private var captureMinFrameIntervalNs: Long = 33_333_333L

  private val mediaProjectionLauncher: ActivityResultLauncher<Intent> =
    registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
      handleMediaProjectionActivityResult(result.resultCode, result.data)
    }

  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge(
      statusBarStyle = SystemBarStyle.dark(Color.BLACK),
      navigationBarStyle = SystemBarStyle.dark(Color.BLACK)
    )
    window.decorView.setBackgroundColor(Color.BLACK)
    super.onCreate(savedInstanceState)

    if (Nt98VoiceForegroundService.isActive) {
      callActive = true
    }

    val content = findViewById<View>(android.R.id.content)
    content.setBackgroundColor(Color.BLACK)
    ViewCompat.setOnApplyWindowInsetsListener(content) { v, insets ->
      val bars = insets.getInsets(
        WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout()
      )
      val ime = insets.getInsets(WindowInsetsCompat.Type.ime())
      v.setPadding(bars.left, bars.top, bars.right, maxOf(bars.bottom, ime.bottom))

      val imeOpen = insets.isVisible(WindowInsetsCompat.Type.ime()) && ime.bottom > 0
      if (imeOpen != lastImeOpen || ime.bottom != lastImeHeightPx) {
        lastImeOpen = imeOpen
        lastImeHeightPx = ime.bottom
        dispatchImeInsetsToWebView(imeOpen, ime.bottom)
      }

      WindowInsetsCompat.CONSUMED
    }
    ViewCompat.requestApplyInsets(content)
    ensureAlertNotificationChannels()
    registerAudioRouteHotplugCallback()
    registerCallActionReceiver()
    registerSystemBackHandler()
    handleIncomingCallActionIntent(intent)
    cleanupStalePendingP2pMediaStoreEntriesAsync()

    Nt98VoiceForegroundService.onUserDisconnectRequested = {
      handleNativeNotificationDisconnect()
    }
  }

  override fun onNewIntent(intent: Intent) {
    super.onNewIntent(intent)
    setIntent(intent)
    handleIncomingCallActionIntent(intent)
  }

  @SuppressLint("JavascriptInterface", "RestrictedApi")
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

    // Pre-hydrate in-memory seed bundle synchronously at DOCUMENT_START (t = 0ms, before ES modules run)
    // whenever WebView starts cold or native filesDir/vault holds newer Keystore-encrypted identity state.
    if (WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) {
      runCatching {
        WebViewCompat.addDocumentStartJavaScript(webView, DOCUMENT_START_VAULT_BOOTSTRAP_JS, setOf("*"))
      }.onFailure { err ->
        Log.w(TAG, "addDocumentStartJavaScript unavailable: $err")
      }
    }

    findViewById<View?>(android.R.id.content)?.let { content ->
      ViewCompat.requestApplyInsets(content)
    }
  }

  override fun onResume() {
    super.onResume()
    if (Nt98VoiceForegroundService.isActive) {
      callActive = true
    }
    if (callActive && hasRecordAudioPermission() &&
      (!Nt98VoiceForegroundService.isActive || !Nt98VoiceForegroundService.isUsingMicrophoneType)
    ) {
      pendingVoiceFgsUpgradeOnMicGrant = false
      val keepMediaProjection = nativeScreenCaptureActive &&
        Nt98VoiceForegroundService.isUsingMediaProjectionType
      Nt98VoiceForegroundService.start(
        this,
        activeCallTitle,
        screenShare = keepMediaProjection,
        hasMediaProjection = keepMediaProjection
      )
    }
    appWebView?.let { wv ->
      wv.onResume()
      wv.resumeTimers()
    }
    flushPendingCallActionIfReady()
    maybeResumePendingApkInstall()
  }

  override fun onPause() {
    super.onPause()
    // Keep WebRTC RTP, AudioWorklet, ring timers, and ICE timers alive when backgrounded or screen-off during an active or ringing call.
    if (callActive || callRinging) {
      appWebView?.let { wv ->
        wv.onResume()
        wv.resumeTimers()
      }
    } else if (nativeScreenCaptureActive) {
      appWebView?.let { wv ->
        wv.onResume()
        wv.resumeTimers()
      }
    }
  }

  override fun onDestroy() {
    stopNativeCallRingtone()
    unregisterCallActionReceiver()
    if (Nt98VoiceForegroundService.onUserDisconnectRequested != null) {
      Nt98VoiceForegroundService.onUserDisconnectRequested = null
    }
    unregisterAudioRouteHotplugCallback()
    // When finishing permanently (e.g. swipe-away or explicit exit, not config change), WebView
    // and all WebRTC/WebAudio engines are destroyed—always tear down FGS, WakeLock/WifiLock,
    // open P2P targets, and the OTA executor to prevent orphaned services and resource leaks.
    if (isFinishing && !isChangingConfigurations) {
      stopNativeScreenAudioCaptureInternal(notifyWebView = false, reason = "activity_destroy")
      abortAllOpenP2pTargets()
      updateCallActiveState(false, "")
      runCatching { otaExecutor.shutdown() }
    }
    appWebView = null
    super.onDestroy()
  }

  private fun hasRecordAudioPermission(): Boolean {
    return ContextCompat.checkSelfPermission(
      this,
      Manifest.permission.RECORD_AUDIO
    ) == PackageManager.PERMISSION_GRANTED
  }

  override fun onRequestPermissionsResult(
    requestCode: Int,
    permissions: Array<out String>,
    grantResults: IntArray
  ) {
    super.onRequestPermissionsResult(requestCode, permissions, grantResults)
    when (requestCode) {
      REQ_POST_NOTIFICATIONS -> {
        val granted = (grantResults.isNotEmpty() && grantResults[0] == PackageManager.PERMISSION_GRANTED) ||
          areNotificationsEnabledInternal()
        if (granted) {
          ensureAlertNotificationChannels()
        }
        dispatchPermissionResultToWebView(
          permission = "POST_NOTIFICATIONS",
          androidPermission = Manifest.permission.POST_NOTIFICATIONS,
          requestCode = requestCode,
          granted = granted
        )
      }
      REQ_BLUETOOTH_CONNECT -> {
        val granted = (grantResults.isNotEmpty() && grantResults[0] == PackageManager.PERMISSION_GRANTED) ||
          (Build.VERSION.SDK_INT < Build.VERSION_CODES.S || ContextCompat.checkSelfPermission(
            this,
            Manifest.permission.BLUETOOTH_CONNECT
          ) == PackageManager.PERMISSION_GRANTED)
        val pendingRoute = pendingAudioRouteAfterBtGrant
        pendingAudioRouteAfterBtGrant = null
        if (granted && pendingRoute != null) {
          applyAudioRouteInternal(pendingRoute)
        }
        notifyAudioRoutesChanged()
        dispatchPermissionResultToWebView(
          permission = "BLUETOOTH_CONNECT",
          androidPermission = Manifest.permission.BLUETOOTH_CONNECT,
          requestCode = requestCode,
          granted = granted
        )
      }
    }

    val micIdx = permissions.indexOf(Manifest.permission.RECORD_AUDIO)
    val micGranted = if (micIdx >= 0 && micIdx < grantResults.size) {
      grantResults[micIdx] == PackageManager.PERMISSION_GRANTED
    } else {
      hasRecordAudioPermission()
    }
    if (micGranted && callActive &&
      (pendingVoiceFgsUpgradeOnMicGrant ||
        !Nt98VoiceForegroundService.isActive ||
        !Nt98VoiceForegroundService.isUsingMicrophoneType)
    ) {
      pendingVoiceFgsUpgradeOnMicGrant = false
      val keepMediaProjection = nativeScreenCaptureActive &&
        Nt98VoiceForegroundService.isUsingMediaProjectionType
      Nt98VoiceForegroundService.start(
        this,
        activeCallTitle,
        screenShare = keepMediaProjection,
        hasMediaProjection = keepMediaProjection
      )
    }
    if (micIdx >= 0) {
      dispatchPermissionResultToWebView(
        permission = "RECORD_AUDIO",
        androidPermission = Manifest.permission.RECORD_AUDIO,
        requestCode = requestCode,
        granted = micGranted
      )
    }
  }

  private fun dispatchPermissionResultToWebView(
    permission: String,
    androidPermission: String,
    requestCode: Int,
    granted: Boolean
  ) {
    val payload = JSONObject().apply {
      put("permission", permission)
      put("androidPermission", androidPermission)
      put("requestCode", requestCode)
      put("granted", granted)
    }.toString()
    val js = "window.dispatchEvent(new CustomEvent('nt98:android-permission-result',{detail:$payload}));"
    runOnUiThread {
      appWebView?.evaluateJavascript(js, null)
    }
  }

  private fun registerCallActionReceiver() {
    if (callActionReceiver != null) return
    val receiver = object : BroadcastReceiver() {
      override fun onReceive(context: Context?, intent: Intent?) {
        if (intent?.action == ACTION_CALL_DECLINE) {
          val caller = intent.getStringExtra(EXTRA_CALLER_HANDLE).orEmpty()
          updateCallRingingState(false, null, null)
          dispatchCallActionToWebView("decline", caller)
        }
      }
    }
    callActionReceiver = receiver
    runCatching {
      ContextCompat.registerReceiver(
        this,
        receiver,
        IntentFilter(ACTION_CALL_DECLINE),
        ContextCompat.RECEIVER_NOT_EXPORTED
      )
    }
  }

  private fun unregisterCallActionReceiver() {
    val receiver = callActionReceiver ?: return
    callActionReceiver = null
    runCatching { unregisterReceiver(receiver) }
  }

  private fun handleIncomingCallActionIntent(intent: Intent?) {
    if (intent == null) return
    when (intent.action) {
      ACTION_CALL_ACCEPT -> {
        val caller = intent.getStringExtra(EXTRA_CALLER_HANDLE).orEmpty()
        updateCallRingingState(false, null, null)
        dispatchCallActionToWebView("accept", caller)
      }
      ACTION_CALL_DECLINE -> {
        val caller = intent.getStringExtra(EXTRA_CALLER_HANDLE).orEmpty()
        updateCallRingingState(false, null, null)
        dispatchCallActionToWebView("decline", caller)
      }
    }
  }

  private fun dispatchCallActionToWebView(action: String, callerHandle: String) {
    val actionId = "ca-${System.currentTimeMillis()}-${callActionSeq.incrementAndGet()}"
    val payload = JSONObject().apply {
      put("action", action)
      put("callerHandle", callerHandle)
      put("actionId", actionId)
    }.toString()
    synchronized(callActionLock) {
      pendingCallActionJson = payload
    }
    flushPendingCallActionIfReady()
  }

  private fun flushPendingCallActionIfReady() {
    val payload = synchronized(callActionLock) { pendingCallActionJson } ?: return
    val wv = appWebView ?: return
    val js = "(function(){if(typeof document==='undefined'||document.readyState!=='complete')return 'defer';window.dispatchEvent(new CustomEvent('nt98:android-call-action',{detail:$payload}));return 'dispatched';})();"
    runOnUiThread {
      wv.evaluateJavascript(js) { result ->
        if (result == "\"dispatched\"") {
          synchronized(callActionLock) {
            if (pendingCallActionJson == payload) {
              pendingCallActionJson = null
            }
          }
        }
      }
    }
  }

  internal fun consumePendingCallActionJsonInternal(): String {
    synchronized(callActionLock) {
      val out = pendingCallActionJson.orEmpty()
      pendingCallActionJson = null
      return out
    }
  }

  private fun registerSystemBackHandler() {
    val callback = object : OnBackPressedCallback(true) {
      override fun handleOnBackPressed() {
        val wv = appWebView
        if (wv == null) {
          if (callActive) {
            moveTaskToBack(true)
          } else {
            isEnabled = false
            onBackPressedDispatcher.onBackPressed()
            isEnabled = true
          }
          return
        }

        wv.evaluateJavascript(
          "(function(){try{return typeof window.__NT98_HANDLE_ANDROID_BACK__==='function'?Boolean(window.__NT98_HANDLE_ANDROID_BACK__()):false;}catch(_){return false;}})()"
        ) { rawResult ->
          if (rawResult == "true") {
            return@evaluateJavascript
          }
          if (wv.canGoBack()) {
            wv.goBack()
            return@evaluateJavascript
          }
          // Preserve active E2EE calls by moving task to background instead of finishing Activity.
          if (callActive) {
            moveTaskToBack(true)
            return@evaluateJavascript
          }
          isEnabled = false
          onBackPressedDispatcher.onBackPressed()
          isEnabled = true
        }
      }
    }
    onBackPressedDispatcher.addCallback(this, callback)
  }

  private fun dispatchImeInsetsToWebView(imeOpen: Boolean, heightPx: Int) {
    val js = "window.dispatchEvent(new CustomEvent('nt98:android-ime',{detail:{open:$imeOpen,heightPx:$heightPx}}));"
    runOnUiThread {
      appWebView?.evaluateJavascript(js, null)
    }
  }

  private fun handleNativeNotificationDisconnect() {
    stopNativeScreenAudioCaptureInternal(notifyWebView = true, reason = "notification_disconnect")
    updateCallActiveState(false, "")
    runOnUiThread {
      appWebView?.evaluateJavascript(
        "window.dispatchEvent(new CustomEvent('nt98:native-hangup',{detail:{source:'notification'}}));",
        null
      )
    }
  }

  private fun registerAudioRouteHotplugCallback() {
    val audioManager = getSystemService(Context.AUDIO_SERVICE) as? AudioManager ?: return
    if (audioDeviceCallback == null) {
      val cb = object : AudioDeviceCallback() {
        override fun onAudioDevicesAdded(addedDevices: Array<out AudioDeviceInfo>?) {
          notifyAudioRoutesChanged()
        }

        override fun onAudioDevicesRemoved(removedDevices: Array<out AudioDeviceInfo>?) {
          val routes = queryAvailableAudioRoutes()
          if (callActive && preferredAudioRoute == ROUTE_BLUETOOTH && !routes.contains(ROUTE_BLUETOOTH)) {
            val fallback = if (routes.contains(ROUTE_EARPIECE)) ROUTE_EARPIECE else ROUTE_SPEAKER
            applyAudioRouteInternal(fallback)
          }
          notifyAudioRoutesChanged()
        }
      }
      audioDeviceCallback = cb
      runCatching { audioManager.registerAudioDeviceCallback(cb, null) }
    }

    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S && commDeviceListener == null) {
      val listener = AudioManager.OnCommunicationDeviceChangedListener { device ->
        if (callActive && !enforcingAudioRoute) {
          val actualRoute = when (device?.type) {
            AudioDeviceInfo.TYPE_BUILTIN_SPEAKER -> ROUTE_SPEAKER
            AudioDeviceInfo.TYPE_BUILTIN_EARPIECE,
            AudioDeviceInfo.TYPE_WIRED_HEADSET,
            AudioDeviceInfo.TYPE_WIRED_HEADPHONES,
            AudioDeviceInfo.TYPE_USB_HEADSET -> ROUTE_EARPIECE
            AudioDeviceInfo.TYPE_BLUETOOTH_SCO,
            AudioDeviceInfo.TYPE_BLUETOOTH_A2DP,
            AudioDeviceInfo.TYPE_BLE_HEADSET,
            AudioDeviceInfo.TYPE_BLE_SPEAKER -> ROUTE_BLUETOOTH
            else -> null
          }
          val desired = preferredAudioRoute
          val now = SystemClock.elapsedRealtime()
          if (desired == ROUTE_SPEAKER &&
            actualRoute != ROUTE_SPEAKER &&
            now - lastAudioRouteEnforceMs >= 400L &&
            queryAvailableAudioRoutes().contains(ROUTE_SPEAKER)
          ) {
            lastAudioRouteEnforceMs = now
            enforcingAudioRoute = true
            try {
              applyAudioRouteInternal(ROUTE_SPEAKER)
            } finally {
              enforcingAudioRoute = false
            }
          }
        }
        notifyAudioRoutesChanged()
      }
      commDeviceListener = listener
      runCatching {
        audioManager.addOnCommunicationDeviceChangedListener(mainExecutor, listener)
      }
    }
  }

  private fun unregisterAudioRouteHotplugCallback() {
    val audioManager = getSystemService(Context.AUDIO_SERVICE) as? AudioManager ?: return
    val cb = audioDeviceCallback
    if (cb != null) {
      audioDeviceCallback = null
      runCatching { audioManager.unregisterAudioDeviceCallback(cb) }
    }
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
      val listener = commDeviceListener as? AudioManager.OnCommunicationDeviceChangedListener
      if (listener != null) {
        commDeviceListener = null
        runCatching { audioManager.removeOnCommunicationDeviceChangedListener(listener) }
      }
    }
  }

  private fun notifyAudioRoutesChanged() {
    val arr = JSONArray()
    for (r in queryAvailableAudioRoutes()) arr.put(r)
    val current = JSONObject.quote(queryCurrentAudioRoute())
    val js = "window.dispatchEvent(new CustomEvent('nt98:android-audio-routes-changed',{detail:{routes:${arr},current:$current}}));"
    runOnUiThread {
      appWebView?.evaluateJavascript(js, null)
    }
  }

  private fun requestVoiceAudioFocus(audioManager: AudioManager) {
    if (activeAudioFocusRequest != null) return
    runCatching {
      val attrs = AudioAttributes.Builder()
        .setUsage(AudioAttributes.USAGE_VOICE_COMMUNICATION)
        .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
        .build()
      val req = AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT)
        .setAudioAttributes(attrs)
        .setAcceptsDelayedFocusGain(true)
        .setOnAudioFocusChangeListener { /* keep WebRTC graph active across transient ducking */ }
        .build()
      audioManager.requestAudioFocus(req)
      activeAudioFocusRequest = req
    }
  }

  private fun abandonVoiceAudioFocus(audioManager: AudioManager) {
    val req = activeAudioFocusRequest ?: return
    activeAudioFocusRequest = null
    runCatching { audioManager.abandonAudioFocusRequest(req) }
  }

  private fun ensureBluetoothConnectPermissionIfNeeded(pendingRoute: String? = null): Boolean {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) return true
    val granted = ContextCompat.checkSelfPermission(
      this,
      Manifest.permission.BLUETOOTH_CONNECT
    ) == PackageManager.PERMISSION_GRANTED
    if (!granted) {
      if (pendingRoute != null) {
        pendingAudioRouteAfterBtGrant = pendingRoute
      }
      runOnUiThread {
        runCatching {
          ActivityCompat.requestPermissions(
            this,
            arrayOf(Manifest.permission.BLUETOOTH_CONNECT),
            REQ_BLUETOOTH_CONNECT
          )
        }
      }
    }
    return granted
  }

  internal fun isCallCurrentlyActive(): Boolean = callActive

  internal fun updateCallRingingState(ringing: Boolean, title: String?, callerHandle: String?) {
    callRinging = ringing
    if (ringing) {
      if (!callerHandle.isNullOrBlank()) {
        ringingCallerHandle = callerHandle.trim().removePrefix("@")
      }
      runOnUiThread {
        appWebView?.let { wv ->
          wv.onResume()
          wv.resumeTimers()
        }
      }
      if (!title.isNullOrBlank()) {
        Log.d(TAG, "Incoming call ringing: $title")
      }
    } else {
      ringingCallerHandle = ""
      stopNativeCallRingtone()
      cancelAlertNotificationInternal("nt98-incoming-call")
    }
  }

  internal fun updateCallActiveState(active: Boolean, title: String) {
    callActive = active
    if (active) {
      callRinging = false
      stopNativeCallRingtone()
      cancelAlertNotificationInternal("nt98-incoming-call")
    }
    val audioManager = getSystemService(Context.AUDIO_SERVICE) as? AudioManager

    if (active) {
      audioManager?.let { am ->
        requestVoiceAudioFocus(am)
        runCatching {
          am.mode = AudioManager.MODE_IN_COMMUNICATION
        }
      }
      applyAudioRouteInternal(preferredAudioRoute)
      val cleanTitle = title.trim().ifEmpty { "NT98 E2EE Call" }
      activeCallTitle = cleanTitle
      pendingVoiceFgsUpgradeOnMicGrant = !hasRecordAudioPermission()
      val keepMediaProjection = nativeScreenCaptureActive &&
        Nt98VoiceForegroundService.isUsingMediaProjectionType
      Nt98VoiceForegroundService.start(
        this,
        cleanTitle,
        screenShare = keepMediaProjection,
        hasMediaProjection = keepMediaProjection
      )
      runOnUiThread {
        appWebView?.let { wv ->
          wv.onResume()
          wv.resumeTimers()
        }
      }
    } else {
      pendingVoiceFgsUpgradeOnMicGrant = false
      if (!nativeScreenCaptureActive) {
        Nt98VoiceForegroundService.stop(this)
      }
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
        abandonVoiceAudioFocus(am)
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
          AudioDeviceInfo.TYPE_BLUETOOTH_A2DP,
          AudioDeviceInfo.TYPE_BLE_HEADSET,
          AudioDeviceInfo.TYPE_BLE_SPEAKER -> return ROUTE_BLUETOOTH
        }
      } else {
        @Suppress("DEPRECATION")
        if (audioManager.isBluetoothScoOn || audioManager.isBluetoothA2dpOn) return ROUTE_BLUETOOTH
        @Suppress("DEPRECATION")
        return if (audioManager.isSpeakerphoneOn) ROUTE_SPEAKER else ROUTE_EARPIECE
      }
    }
    return preferredAudioRoute
  }

  internal fun applyAudioRouteInternal(requestedRoute: String): String {
    val requested = when (requestedRoute.trim().lowercase(Locale.ROOT)) {
      ROUTE_EARPIECE -> ROUTE_EARPIECE
      ROUTE_BLUETOOTH -> ROUTE_BLUETOOTH
      else -> ROUTE_SPEAKER
    }
    if (requested == ROUTE_BLUETOOTH && !ensureBluetoothConnectPermissionIfNeeded(ROUTE_BLUETOOTH)) {
      return queryCurrentAudioRoute()
    }
    val availableRoutes = queryAvailableAudioRoutes()
    val target = if (availableRoutes.contains(requested)) requested else ROUTE_SPEAKER

    val audioManager = getSystemService(Context.AUDIO_SERVICE) as? AudioManager
    if (audioManager == null) {
      preferredAudioRoute = target
      return queryCurrentAudioRoute()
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
          } ?: devices.firstOrNull {
            it.type == AudioDeviceInfo.TYPE_BLUETOOTH_A2DP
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
        val prevPreferred = preferredAudioRoute
        preferredAudioRoute = target
        val applied = chosen?.let { audioManager.setCommunicationDevice(it) } ?: false
        if (applied) {
          return queryCurrentAudioRoute()
        }
        preferredAudioRoute = prevPreferred
      }

      // Fallback for API 29-30 or emulator virtual audio HALs without communicationDevice entries.
      when (target) {
        ROUTE_BLUETOOTH -> {
          @Suppress("DEPRECATION")
          audioManager.isSpeakerphoneOn = false
          val hasSco = audioManager.getDevices(AudioManager.GET_DEVICES_OUTPUTS).any {
            it.type == AudioDeviceInfo.TYPE_BLUETOOTH_SCO
          }
          if (hasSco) {
            @Suppress("DEPRECATION")
            runCatching { audioManager.startBluetoothSco() }
            @Suppress("DEPRECATION")
            audioManager.isBluetoothScoOn = true
          } else {
            @Suppress("DEPRECATION")
            audioManager.isBluetoothScoOn = false
          }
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

    return queryCurrentAudioRoute()
  }

  /* ========================================================================
     Atomic Android Keystore AES-GCM Identity Vault (`filesDir/vault/nt98-identity-vault.v1.json`)
     ======================================================================== */

  private fun vaultDir(): File = File(filesDir, "vault").apply { mkdirs() }
  private fun vaultPrimaryFile(): File = File(vaultDir(), VAULT_FILE_NAME)
  private fun vaultBackupFile(): File = File(vaultDir(), "$VAULT_FILE_NAME.bak")
  private fun vaultTempFile(): File = File(vaultDir(), "$VAULT_FILE_NAME.tmp")

  private fun getOrCreateVaultMasterKey(): SecretKey {
    val ks = KeyStore.getInstance(ANDROID_KEYSTORE_PROVIDER).apply { load(null) }
    val existing = ks.getKey(ANDROID_KEYSTORE_VAULT_ALIAS, null) as? SecretKey
    if (existing != null) return existing
    val keyGen = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, ANDROID_KEYSTORE_PROVIDER)
    val spec = KeyGenParameterSpec.Builder(
      ANDROID_KEYSTORE_VAULT_ALIAS,
      KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT
    )
      .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
      .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
      .setKeySize(256)
      .build()
    keyGen.init(spec)
    return keyGen.generateKey()
  }

  private fun sealVaultWithKeystore(plainJson: String): String {
    val cipher = Cipher.getInstance(AES_GCM_TRANSFORMATION)
    cipher.init(Cipher.ENCRYPT_MODE, getOrCreateVaultMasterKey())
    val iv = cipher.iv
    val ct = cipher.doFinal(plainJson.toByteArray(StandardCharsets.UTF_8))
    return JSONObject().apply {
      put("format", VAULT_KEYSTORE_FORMAT)
      put("ivB64", Base64.encodeToString(iv, Base64.NO_WRAP))
      put("ctB64", Base64.encodeToString(ct, Base64.NO_WRAP))
    }.toString()
  }

  private fun openVaultFromKeystoreEnvelope(obj: JSONObject): String? {
    val ivB64 = obj.optString("ivB64", "").trim()
    val ctB64 = obj.optString("ctB64", "").trim()
    if (ivB64.isEmpty() || ctB64.isEmpty()) return null
    val iv = Base64.decode(ivB64, Base64.DEFAULT)
    val ct = Base64.decode(ctB64, Base64.DEFAULT)
    val cipher = Cipher.getInstance(AES_GCM_TRANSFORMATION)
    cipher.init(Cipher.DECRYPT_MODE, getOrCreateVaultMasterKey(), GCMParameterSpec(128, iv))
    val plain = String(cipher.doFinal(ct), StandardCharsets.UTF_8).trim()
    return if (plain.startsWith("{") && plain.endsWith("}")) plain else null
  }

  internal fun readIdentityVaultInternal(): String {
    synchronized(vaultLock) {
      for (candidate in listOf(vaultPrimaryFile(), vaultBackupFile())) {
        if (!candidate.isFile || candidate.length() <= 2L) continue
        val text = runCatching {
          candidate.readText(StandardCharsets.UTF_8).trim()
        }.getOrNull() ?: continue
        if (!text.startsWith("{") || !text.endsWith("}")) continue
        val obj = runCatching { JSONObject(text) }.getOrNull() ?: continue

        if (obj.optString("format") == VAULT_KEYSTORE_FORMAT) {
          val decrypted = runCatching { openVaultFromKeystoreEnvelope(obj) }.getOrNull()
          if (!decrypted.isNullOrEmpty()) {
            val decObj = runCatching { JSONObject(decrypted) }.getOrNull()
            if (decObj != null && (decObj.optJSONObject("entries") != null || decObj.optJSONObject("profile") != null)) {
              return decrypted
            }
          }
          continue
        }

        // Auto-migrate legacy plaintext JSON vault to Android Keystore AES-GCM at rest.
        val isLegacyPlaintext = obj.optJSONObject("entries") != null || obj.optJSONObject("profile") != null
        if (isLegacyPlaintext) {
          if (obj.optJSONObject("entries") != null) {
            runCatching { writeIdentityVaultInternal(text) }
          }
          return text
        }
      }
      return ""
    }
  }

  internal fun writeIdentityVaultInternal(payloadJson: String?): Boolean {
    val trimmed = payloadJson?.trim().orEmpty()
    if (trimmed.length < 2 || trimmed.length > MAX_VAULT_BYTES) return false
    if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return false
    val validJson = runCatching {
      val obj = JSONObject(trimmed)
      val entries = obj.optJSONObject("entries")
      entries != null && entries.length() > 0
    }.getOrDefault(false)
    if (!validJson) return false

    synchronized(vaultLock) {
      return runCatching {
        val dir = vaultDir()
        if (!dir.exists()) dir.mkdirs()
        val sealedEnvelope = sealVaultWithKeystore(trimmed)
        val tmp = vaultTempFile()
        val primary = vaultPrimaryFile()
        val backup = vaultBackupFile()
        val bytes = sealedEnvelope.toByteArray(StandardCharsets.UTF_8)

        FileOutputStream(tmp).use { fos ->
          fos.write(bytes)
          fos.flush()
          fos.fd.sync()
        }

        if (primary.isFile && primary.length() > 2L) {
          runCatching { primary.copyTo(backup, overwrite = true) }
        }

        if (!tmp.renameTo(primary)) {
          tmp.copyTo(primary, overwrite = true)
          tmp.delete()
        }
        true
      }.onFailure { err ->
        Log.e(TAG, "Failed writing atomic Keystore-encrypted identity vault: $err")
      }.getOrDefault(false)
    }
  }

  internal fun clearIdentityVaultInternal(): Boolean {
    synchronized(vaultLock) {
      return runCatching {
        vaultTempFile().delete()
        vaultPrimaryFile().delete()
        vaultBackupFile().delete()
        true
      }.getOrDefault(false)
    }
  }

  /* ========================================================================
     Streaming MediaStore.Downloads for Zero-Cache P2P Transfers (`Download/AGORA98`)
     ======================================================================== */

  private fun cleanupStalePendingP2pMediaStoreEntriesAsync() {
    runCatching {
      otaExecutor.execute {
        runCatching {
          val resolver = contentResolver
          val projection = arrayOf(
            MediaStore.MediaColumns._ID,
            MediaStore.MediaColumns.RELATIVE_PATH,
            MediaStore.MediaColumns.IS_PENDING
          )
          val selection = "${MediaStore.MediaColumns.IS_PENDING} = 1 AND ${MediaStore.MediaColumns.RELATIVE_PATH} LIKE ?"
          val selectionArgs = arrayOf("${Environment.DIRECTORY_DOWNLOADS}/AGORA98%")
          val activeUris = p2pTargets.values.mapNotNull { it.mediaUri }.toSet()
          val staleUris = mutableListOf<Uri>()
          val cursor = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            val queryArgs = Bundle().apply {
              putInt(MediaStore.QUERY_ARG_MATCH_PENDING, MediaStore.MATCH_INCLUDE)
              putString(ContentResolver.QUERY_ARG_SQL_SELECTION, selection)
              putStringArray(ContentResolver.QUERY_ARG_SQL_SELECTION_ARGS, selectionArgs)
            }
            resolver.query(MediaStore.Downloads.EXTERNAL_CONTENT_URI, projection, queryArgs, null)
          } else {
            @Suppress("DEPRECATION")
            val collection = MediaStore.setIncludePending(MediaStore.Downloads.EXTERNAL_CONTENT_URI)
            resolver.query(collection, projection, selection, selectionArgs, null)
          }
          cursor?.use { c ->
            val idCol = c.getColumnIndex(MediaStore.MediaColumns._ID)
            if (idCol >= 0) {
              while (c.moveToNext()) {
                val id = c.getLong(idCol)
                val uri = Uri.withAppendedPath(MediaStore.Downloads.EXTERNAL_CONTENT_URI, id.toString())
                if (!activeUris.contains(uri)) {
                  staleUris.add(uri)
                }
              }
            }
          }
          for (staleUri in staleUris) {
            runCatching { resolver.delete(staleUri, null, null) }
          }
          if (staleUris.isNotEmpty()) {
            Log.i(TAG, "Cleaned up ${staleUris.size} stale IS_PENDING MediaStore P2P entries")
          }
        }.onFailure { err ->
          Log.w(TAG, "Stale IS_PENDING MediaStore cleanup skipped: $err")
        }
      }
    }
  }

  internal fun openP2pMediaStoreTargetInternal(
    transferId: String?,
    fileName: String?,
    expectedBytes: Long
  ): String {
    val cleanId = transferId?.trim()?.takeIf { it.isNotEmpty() }
      ?: "p2p-${System.currentTimeMillis()}"
    p2pTargets[cleanId]?.let { existing ->
      return JSONObject().apply {
        put("ok", true)
        put("targetId", existing.targetId)
        put("destPath", "Downloads/AGORA98/${existing.fileName}")
        put("fileName", existing.fileName)
        put("expectedBytes", existing.expectedBytes)
      }.toString()
    }

    val safeName = sanitizeExportFilename(fileName, "agora98-transfer.bin")
    val safeExpected = expectedBytes.coerceAtLeast(0L)

    val mediaTarget = runCatching {
      val resolver = contentResolver
      val values = ContentValues().apply {
        put(MediaStore.MediaColumns.DISPLAY_NAME, safeName)
        put(MediaStore.MediaColumns.MIME_TYPE, "application/octet-stream")
        put(MediaStore.MediaColumns.RELATIVE_PATH, "${Environment.DIRECTORY_DOWNLOADS}/AGORA98")
        put(MediaStore.MediaColumns.IS_PENDING, 1)
      }
      val uri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)
        ?: error("MediaStore.Downloads returned null URI")
      val pfd = runCatching { resolver.openFileDescriptor(uri, "rw") }.getOrNull()
      val outStream: OutputStream? = if (pfd != null) {
        null
      } else {
        resolver.openOutputStream(uri, "w") ?: error("Unable to open MediaStore output stream")
      }
      P2pMediaStoreTarget(
        targetId = cleanId,
        transferId = cleanId,
        fileName = safeName,
        expectedBytes = safeExpected,
        mediaUri = uri,
        fallbackFile = null,
        pfd = pfd,
        fallbackRaf = null,
        outStream = outStream
      )
    }.getOrNull()

    val resolvedTarget = mediaTarget ?: runCatching {
      val dir = File(getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS) ?: filesDir, "AGORA98").apply { mkdirs() }
      val targetFile = File(dir, safeName)
      val raf = RandomAccessFile(targetFile, "rw").apply { setLength(0L) }
      P2pMediaStoreTarget(
        targetId = cleanId,
        transferId = cleanId,
        fileName = safeName,
        expectedBytes = safeExpected,
        mediaUri = null,
        fallbackFile = targetFile,
        pfd = null,
        fallbackRaf = raf,
        outStream = null
      )
    }.getOrElse { err ->
      return JSONObject().apply {
        put("ok", false)
        put("error", "Unable to open Android MediaStore download target: ${err.message}")
      }.toString()
    }

    p2pTargets[cleanId] = resolvedTarget
    val destLabel = resolvedTarget.fallbackFile?.absolutePath ?: "Downloads/AGORA98/$safeName"
    return JSONObject().apply {
      put("ok", true)
      put("targetId", cleanId)
      put("destPath", destLabel)
      put("fileName", safeName)
      put("expectedBytes", safeExpected)
    }.toString()
  }

  internal fun writeP2pMediaStoreChunkInternal(
    targetId: String?,
    chunkIndex: Int,
    chunkB64: String?
  ): String = writeP2pMediaStoreChunkAtInternal(targetId, chunkIndex, -1L, chunkB64)

  internal fun writeP2pMediaStoreChunkAtInternal(
    targetId: String?,
    chunkIndex: Int,
    byteOffset: Long,
    chunkB64: String?
  ): String {
    val cleanId = targetId?.trim().orEmpty()
    val target = p2pTargets[cleanId]
      ?: return JSONObject().apply {
        put("ok", false)
        put("error", "Unknown P2P MediaStore target '$cleanId'")
      }.toString()
    if (chunkIndex < 0) {
      return JSONObject().apply {
        put("ok", false)
        put("error", "Invalid negative P2P chunkIndex=$chunkIndex")
      }.toString()
    }
    if (byteOffset < -1L) {
      return JSONObject().apply {
        put("ok", false)
        put("error", "Invalid negative P2P byteOffset=$byteOffset")
      }.toString()
    }
    val rawB64 = chunkB64?.trim().orEmpty()
    val decoded = runCatching { Base64.decode(rawB64, Base64.DEFAULT) }.getOrElse { err ->
      return JSONObject().apply {
        put("ok", false)
        put("error", "Invalid base64 chunk payload: ${err.message}")
      }.toString()
    }

    synchronized(target) {
      if (!target.seenChunks.add(chunkIndex)) {
        return JSONObject().apply {
          put("ok", true)
          put("targetId", cleanId)
          put("writtenBytes", target.writtenBytes)
          put("chunkBytes", 0)
          put("deduped", true)
        }.toString()
      }
      return runCatching {
        val effectiveOffset = if (byteOffset >= 0L) byteOffset else target.maxWrittenEnd
        val fd = target.pfd?.fileDescriptor ?: target.fallbackRaf?.fd
        if (fd != null) {
          var written = 0
          while (written < decoded.size) {
            val n = Os.pwrite(
              fd,
              decoded,
              written,
              decoded.size - written,
              effectiveOffset + written.toLong()
            )
            if (n <= 0) error("Os.pwrite returned $n at offset ${effectiveOffset + written}")
            written += n
          }
        } else {
          val out = target.outStream ?: error("MediaStore stream already closed")
          if (byteOffset >= 0L && byteOffset != target.writtenBytes) {
            error("Seekable FileDescriptor unavailable for out-of-order byteOffset=$byteOffset (written=${target.writtenBytes})")
          }
          out.write(decoded)
          out.flush()
        }
        target.writtenBytes += decoded.size.toLong()
        target.maxWrittenEnd = maxOf(target.maxWrittenEnd, effectiveOffset + decoded.size.toLong())
        JSONObject().apply {
          put("ok", true)
          put("targetId", cleanId)
          put("writtenBytes", target.writtenBytes)
          put("chunkBytes", decoded.size)
          put("deduped", false)
        }.toString()
      }.getOrElse { err ->
        target.seenChunks.remove(chunkIndex)
        JSONObject().apply {
          put("ok", false)
          put("error", "Failed writing MediaStore chunk $chunkIndex: ${err.message}")
        }.toString()
      }
    }
  }

  internal fun finishP2pMediaStoreTargetInternal(targetId: String?): String {
    val cleanId = targetId?.trim().orEmpty()
    val target = p2pTargets.remove(cleanId)
      ?: return JSONObject().apply {
        put("ok", false)
        put("error", "Unknown P2P MediaStore target '$cleanId'")
      }.toString()

    synchronized(target) {
      return runCatching {
        target.outStream?.flush()
        runCatching { target.pfd?.fileDescriptor?.sync() }
        runCatching { target.fallbackRaf?.fd?.sync() }
        runCatching { target.outStream?.close() }
        runCatching { target.fallbackRaf?.close() }
        runCatching { target.pfd?.close() }

        target.mediaUri?.let { uri ->
          val complete = ContentValues().apply {
            put(MediaStore.MediaColumns.IS_PENDING, 0)
          }
          contentResolver.update(uri, complete, null, null)
        }
        val destLabel = target.fallbackFile?.absolutePath ?: "Downloads/AGORA98/${target.fileName}"
        JSONObject().apply {
          put("ok", true)
          put("targetId", cleanId)
          put("destPath", destLabel)
          put("totalBytes", target.writtenBytes)
        }.toString()
      }.getOrElse { err ->
        JSONObject().apply {
          put("ok", false)
          put("error", "Failed finalizing MediaStore download: ${err.message}")
        }.toString()
      }
    }
  }

  internal fun abortP2pMediaStoreTargetInternal(targetId: String?): Boolean {
    val cleanId = targetId?.trim().orEmpty()
    val target = p2pTargets.remove(cleanId) ?: return false
    synchronized(target) {
      runCatching { target.outStream?.close() }
      runCatching { target.fallbackRaf?.close() }
      runCatching { target.pfd?.close() }
      target.mediaUri?.let { uri ->
        runCatching { contentResolver.delete(uri, null, null) }
      }
      target.fallbackFile?.let { file ->
        runCatching { file.delete() }
      }
      return true
    }
  }

  private fun abortAllOpenP2pTargets() {
    for (key in p2pTargets.keys.toList()) {
      abortP2pMediaStoreTargetInternal(key)
    }
  }

  /* ========================================================================
     Recovery Kit Native Save to Downloads (`Download/AGORA98`) & Share Sheet
     ======================================================================== */

  private fun sanitizeExportFilename(rawName: String?, defaultName: String): String {
    val cleaned = rawName.orEmpty().trim().map { ch ->
      if (ch == '/' || ch == '\\' || ch == '\u0000' || ch == ':' || ch == '*' ||
        ch == '?' || ch == '"' || ch == '<' || ch == '>' || ch == '|' || ch.isISOControl()
      ) '_' else ch
    }.joinToString("").trim().trim('.')
    return cleaned.ifEmpty { defaultName }
  }

  private fun decodeRecoveryPayloadBytes(contentOrBase64: String): ByteArray {
    val trimmed = contentOrBase64.trim()
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      return trimmed.toByteArray(StandardCharsets.UTF_8)
    }
    return runCatching {
      val decoded = Base64.decode(trimmed, Base64.DEFAULT)
      if (decoded.isNotEmpty()) decoded else trimmed.toByteArray(StandardCharsets.UTF_8)
    }.getOrElse {
      trimmed.toByteArray(StandardCharsets.UTF_8)
    }
  }

  internal fun saveRecoveryKitToDownloadsInternal(fileName: String?, content: String?): String {
    val rawContent = content?.takeIf { it.isNotBlank() } ?: return ""
    val safeName = sanitizeExportFilename(fileName, "agora98-recovery.nt98key")
    val payloadBytes = decodeRecoveryPayloadBytes(rawContent)
    val mimeType = if (safeName.endsWith(".json", ignoreCase = true)) {
      "application/json"
    } else {
      "application/octet-stream"
    }

    // Primary (Android 10+ / minSdk 29): public Downloads/AGORA98 via MediaStore.Downloads (zero storage permission required)
    val mediaSaved = runCatching {
      val resolver = contentResolver
      val values = ContentValues().apply {
        put(MediaStore.MediaColumns.DISPLAY_NAME, safeName)
        put(MediaStore.MediaColumns.MIME_TYPE, mimeType)
        put(MediaStore.MediaColumns.RELATIVE_PATH, "${Environment.DIRECTORY_DOWNLOADS}/AGORA98")
        put(MediaStore.MediaColumns.IS_PENDING, 1)
      }
      val uri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)
        ?: error("MediaStore.Downloads returned null URI")
      resolver.openOutputStream(uri)?.use { out ->
        out.write(payloadBytes)
        out.flush()
      } ?: error("Unable to open MediaStore output stream")

      val complete = ContentValues().apply {
        put(MediaStore.MediaColumns.IS_PENDING, 0)
      }
      resolver.update(uri, complete, null, null)
      "Downloads/AGORA98/$safeName"
    }.getOrNull()

    if (!mediaSaved.isNullOrEmpty()) {
      return mediaSaved
    }

    // Fallback for custom AOSP builds without MediaStore Downloads provider
    return runCatching {
      val dir = File(getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS) ?: filesDir, "AGORA98").apply { mkdirs() }
      val target = File(dir, safeName)
      FileOutputStream(target).use { fos ->
        fos.write(payloadBytes)
        fos.flush()
        fos.fd.sync()
      }
      target.absolutePath
    }.onFailure { err ->
      Log.e(TAG, "Failed saving recovery kit: $err")
    }.getOrDefault("")
  }

  internal fun shareRecoveryKitInternal(fileName: String?, content: String?): Boolean {
    val rawContent = content?.takeIf { it.isNotBlank() } ?: return false
    val safeName = sanitizeExportFilename(fileName, "agora98-recovery.nt98key")
    val payloadBytes = decodeRecoveryPayloadBytes(rawContent)
    return runCatching {
      // Write transient share file into cacheDir/updates (`nt98_cache_updates` FileProvider root)
      // so `filesDir/vault/` remains dedicated exclusively to atomic vault state.
      val shareDir = File(cacheDir, "updates").apply { mkdirs() }
      val exportFile = File(shareDir, safeName)
      FileOutputStream(exportFile).use { fos ->
        fos.write(payloadBytes)
        fos.flush()
        fos.fd.sync()
      }
      val uri = FileProvider.getUriForFile(this, "$packageName.fileprovider", exportFile)
      val sendIntent = Intent(Intent.ACTION_SEND).apply {
        type = "application/octet-stream"
        putExtra(Intent.EXTRA_STREAM, uri)
        putExtra(Intent.EXTRA_SUBJECT, "AGORA98 Encrypted Recovery Kit ($safeName)")
        addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
      }
      val chooser = Intent.createChooser(sendIntent, "Save AGORA98 Recovery Kit").apply {
        addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
      }
      runOnUiThread {
        runCatching { startActivity(chooser) }.onFailure { err ->
          Log.e(TAG, "Failed launching recovery kit chooser on UI thread: $err")
        }
      }
      true
    }.onFailure { err ->
      Log.e(TAG, "Failed launching recovery kit share sheet: $err")
    }.getOrDefault(false)
  }

  /* ========================================================================
     Native Allowlisted Release Checksum Fetcher & Streaming OTA APK Installer
     ======================================================================== */

  private fun isAllowedReleaseUrl(url: String): Boolean {
    val clean = url.trim()
    return clean.startsWith("https://github.com/EreaderSparrow/AGORA98/") ||
      clean.startsWith("https://objects.githubusercontent.com/") ||
      clean.startsWith("https://release-assets.githubusercontent.com/") ||
      clean.startsWith("https://codeload.github.com/EreaderSparrow/AGORA98/")
  }

  /**
   * Native CORS-immune fetcher for `SHA256SUMS.txt` on official AGORA98 GitHub Releases.
   * Enforces `isAllowedReleaseUrl(currentUrl)` on EVERY redirect hop and caps body size at 256 KiB.
   */
  internal fun fetchAllowedReleaseTextInternal(url: String?): String {
    val initialUrl = url?.trim().orEmpty()
    if (!isAllowedReleaseUrl(initialUrl)) return ""

    return runCatching {
      var currentUrl = initialUrl
      var redirects = 0
      var conn: HttpURLConnection? = null

      while (redirects <= MAX_OTA_REDIRECTS) {
        if (!isAllowedReleaseUrl(currentUrl)) {
          throw SecurityException("Rejected untrusted redirect URL while fetching release checksums")
        }
        val parsedUrl = URL(currentUrl)
        if (!parsedUrl.protocol.equals("https", ignoreCase = true)) {
          throw SecurityException("Refused non-HTTPS URL while fetching release checksums")
        }
        val c = (parsedUrl.openConnection() as HttpURLConnection).apply {
          instanceFollowRedirects = false
          connectTimeout = 10_000
          readTimeout = 15_000
          requestMethod = "GET"
          setRequestProperty("Accept", "text/plain, */*")
          setRequestProperty("User-Agent", "AGORA98-Android-OTA/${BuildConfig.VERSION_NAME}")
        }
        val status = c.responseCode
        if (status in listOf(301, 302, 303, 307, 308)) {
          val location = c.getHeaderField("Location")?.trim().orEmpty()
          c.disconnect()
          if (location.isEmpty()) return ""
          currentUrl = URL(parsedUrl, location).toString()
          if (!isAllowedReleaseUrl(currentUrl)) {
            throw SecurityException("Rejected untrusted redirect target while fetching release checksums")
          }
          redirects += 1
          continue
        }
        if (status != HttpURLConnection.HTTP_OK) {
          c.disconnect()
          return ""
        }
        conn = c
        break
      }

      val activeConn = conn ?: return ""
      try {
        val contentLen = activeConn.contentLengthLong
        if (contentLen > MAX_RELEASE_TEXT_BYTES.toLong()) {
          return ""
        }
        activeConn.inputStream.use { input ->
          val out = ByteArrayOutputStream()
          val buf = ByteArray(8 * 1024)
          var total = 0
          while (true) {
            val read = input.read(buf)
            if (read <= 0) break
            total += read
            if (total > MAX_RELEASE_TEXT_BYTES) {
              return ""
            }
            out.write(buf, 0, read)
          }
          out.toByteArray().toString(StandardCharsets.UTF_8)
        }
      } finally {
        activeConn.disconnect()
      }
    }.onFailure { err ->
      Log.w(TAG, "fetchAllowedReleaseText failed: $err")
    }.getOrDefault("")
  }

  private fun emitOtaProgress(
    phase: String,
    assetName: String,
    receivedBytes: Long,
    totalBytes: Long,
    verifiedSha256: Boolean,
    message: String,
    error: String? = null,
    sha256Actual: String? = null,
    certMigrationHold: Boolean = false
  ) {
    val percent = if (totalBytes > 0L) {
      ((receivedBytes * 100L) / totalBytes).coerceIn(0L, 100L).toInt()
    } else if (phase == "ready" || phase == "permission_required" || phase == "installing" || phase == "done") {
      100
    } else {
      0
    }
    val payload = JSONObject().apply {
      put("phase", phase)
      put("assetName", assetName)
      put("receivedBytes", receivedBytes)
      put("bytesDownloaded", receivedBytes)
      put("totalBytes", totalBytes)
      put("percent", percent)
      put("verifiedSha256", verifiedSha256)
      put("certMigrationHold", certMigrationHold)
      put("message", message)
      if (!sha256Actual.isNullOrEmpty()) put("sha256Actual", sha256Actual)
      if (!error.isNullOrEmpty()) put("error", error) else put("error", JSONObject.NULL)
    }
    val jsonStr = payload.toString()
    lastOtaStatusJson = jsonStr
    val js = "window.dispatchEvent(new CustomEvent('nt98:apk-update-progress',{detail:$jsonStr}));"
    runOnUiThread {
      appWebView?.evaluateJavascript(js, null)
    }
  }

  private fun bytesToHexLower(bytes: ByteArray): String {
    val sb = StringBuilder(bytes.size * 2)
    for (b in bytes) {
      val v = b.toInt() and 0xff
      sb.append(HEX_CHARS[v ushr 4])
      sb.append(HEX_CHARS[v and 0x0f])
    }
    return sb.toString()
  }

  private fun verifyValidApkZipHeader(apkFile: File): Boolean {
    if (!apkFile.isFile || apkFile.length() < 64L) return false
    return runCatching {
      val header = ByteArray(4)
      FileInputStream(apkFile).use { fis ->
        fis.read(header) == 4 &&
          header[0] == 0x50.toByte() &&
          header[1] == 0x4B.toByte() &&
          header[2] == 0x03.toByte() &&
          header[3] == 0x04.toByte()
      }
    }.getOrDefault(false)
  }

  private fun extractSigningCertDigests(pkgInfo: PackageInfo?): Set<String> {
    val signingInfo = pkgInfo?.signingInfo ?: return emptySet()
    val sigs = if (signingInfo.hasMultipleSigners()) {
      signingInfo.apkContentsSigners
    } else {
      signingInfo.signingCertificateHistory
    } ?: return emptySet()
    val out = mutableSetOf<String>()
    for (sig in sigs) {
      runCatching {
        val digest = MessageDigest.getInstance("SHA-256").digest(sig.toByteArray())
        out.add(bytesToHexLower(digest))
      }
    }
    return out
  }

  private data class ApkSigningInspection(
    val validSignedArchive: Boolean,
    val signatureMatchesInstalled: Boolean,
    val archiveCertDigests: Set<String>,
    val installedCertDigests: Set<String>
  )

  private fun inspectApkSigningCertificates(apkFile: File): ApkSigningInspection {
    return runCatching {
      val flags = PackageManager.GET_SIGNING_CERTIFICATES
      val installedInfo = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
        packageManager.getPackageInfo(packageName, PackageManager.PackageInfoFlags.of(flags.toLong()))
      } else {
        @Suppress("DEPRECATION")
        packageManager.getPackageInfo(packageName, flags)
      }
      val archiveInfo = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
        packageManager.getPackageArchiveInfo(apkFile.absolutePath, PackageManager.PackageInfoFlags.of(flags.toLong()))
      } else {
        @Suppress("DEPRECATION")
        packageManager.getPackageArchiveInfo(apkFile.absolutePath, flags)
      }
      val installedCerts = extractSigningCertDigests(installedInfo)
      val archiveCerts = extractSigningCertDigests(archiveInfo)
      if (archiveInfo == null || archiveCerts.isEmpty()) {
        return ApkSigningInspection(
          validSignedArchive = false,
          signatureMatchesInstalled = false,
          archiveCertDigests = emptySet(),
          installedCertDigests = installedCerts
        )
      }
      val matches = installedCerts.isEmpty() || installedCerts.intersect(archiveCerts).isNotEmpty()
      ApkSigningInspection(
        validSignedArchive = true,
        signatureMatchesInstalled = matches,
        archiveCertDigests = archiveCerts,
        installedCertDigests = installedCerts
      )
    }.getOrElse {
      ApkSigningInspection(
        validSignedArchive = false,
        signatureMatchesInstalled = false,
        archiveCertDigests = emptySet(),
        installedCertDigests = emptySet()
      )
    }
  }

  internal fun downloadAndInstallApkInternal(
    assetUrl: String?,
    assetName: String?,
    expectedSha256: String?
  ): String {
    val cleanUrl = assetUrl?.trim().orEmpty()
    val safeName = sanitizeExportFilename(assetName, "NT98_android_universal.apk")
    val expectedHex = expectedSha256?.trim()?.lowercase(Locale.ROOT).orEmpty()

    if (!isAllowedReleaseUrl(cleanUrl)) {
      val msg = "Rejected untrusted APK update URL (must originate from official AGORA98 GitHub Releases over HTTPS)"
      emitOtaProgress("error", safeName, 0L, 0L, false, msg, error = msg)
      return JSONObject().put("ok", false).put("error", msg).toString()
    }
    if (!safeName.endsWith(".apk", ignoreCase = true)) {
      val msg = "Rejected update asset '$safeName' (expected .apk package)"
      emitOtaProgress("error", safeName, 0L, 0L, false, msg, error = msg)
      return JSONObject().put("ok", false).put("error", msg).toString()
    }
    if (expectedHex.length != 64 || !expectedHex.all { it in '0'..'9' || it in 'a'..'f' }) {
      val msg = "Rejected unverified APK update: valid 64-hex SHA-256 digest from SHA256SUMS.txt is required"
      emitOtaProgress("error", safeName, 0L, 0L, false, msg, error = msg)
      return JSONObject().put("ok", false).put("error", msg).toString()
    }
    if (otaInProgress) {
      return JSONObject()
        .put("ok", true)
        .put("started", true)
        .put("message", "APK update download already in progress")
        .toString()
    }

    otaInProgress = true
    emitOtaProgress("downloading", safeName, 0L, 0L, false, "Connecting to GitHub Releases for $safeName...")

    otaExecutor.execute {
      val updatesDir = File(filesDir, "updates").apply { mkdirs() }
      val partFile = File(updatesDir, "$safeName.part")
      val finalFile = File(updatesDir, safeName)

      try {
        // Purge old partial or stale APKs before streaming new release
        updatesDir.listFiles()?.forEach { f ->
          if (f.name != finalFile.name) runCatching { f.delete() }
        }
        runCatching { finalFile.delete() }

        var currentUrl = cleanUrl
        var redirects = 0
        var conn: HttpURLConnection? = null

        while (redirects <= MAX_OTA_REDIRECTS) {
          if (!isAllowedReleaseUrl(currentUrl)) {
            throw SecurityException("Rejected untrusted redirect URL during OTA APK download")
          }
          val parsedUrl = URL(currentUrl)
          if (!parsedUrl.protocol.equals("https", ignoreCase = true)) {
            throw SecurityException("Refused non-HTTPS redirect during OTA download")
          }
          val c = (parsedUrl.openConnection() as HttpURLConnection).apply {
            instanceFollowRedirects = false
            connectTimeout = 15_000
            readTimeout = 30_000
            requestMethod = "GET"
            setRequestProperty("Accept", "application/octet-stream")
            setRequestProperty("User-Agent", "AGORA98-Android-OTA/${BuildConfig.VERSION_NAME}")
          }
          val status = c.responseCode
          if (status in listOf(301, 302, 303, 307, 308)) {
            val location = c.getHeaderField("Location")?.trim().orEmpty()
            c.disconnect()
            if (location.isEmpty()) throw IllegalStateException("Empty redirect Location from GitHub Releases")
            currentUrl = URL(parsedUrl, location).toString()
            if (!isAllowedReleaseUrl(currentUrl)) {
              throw SecurityException("Rejected untrusted redirect target during OTA APK download")
            }
            redirects += 1
            continue
          }
          if (status != HttpURLConnection.HTTP_OK) {
            c.disconnect()
            throw IllegalStateException("GitHub Releases asset download returned HTTP $status")
          }
          conn = c
          break
        }

        val activeConn = conn ?: throw IllegalStateException("Too many redirects downloading APK")
        val totalBytes = activeConn.contentLengthLong.coerceAtLeast(0L)
        val sha256 = MessageDigest.getInstance("SHA-256")
        var downloadedBytes = 0L
        var lastEmitMs = 0L

        try {
          activeConn.inputStream.use { input ->
            FileOutputStream(partFile).use { fos ->
              val buffer = ByteArray(64 * 1024)
              while (true) {
                val read = input.read(buffer)
                if (read <= 0) break
                fos.write(buffer, 0, read)
                sha256.update(buffer, 0, read)
                downloadedBytes += read.toLong()

                val now = System.currentTimeMillis()
                if (now - lastEmitMs >= 120L) {
                  lastEmitMs = now
                  val pctLabel = if (totalBytes > 0L) " (${(downloadedBytes * 100L / totalBytes).coerceIn(0L, 100L)}%)" else ""
                  emitOtaProgress(
                    phase = "downloading",
                    assetName = safeName,
                    receivedBytes = downloadedBytes,
                    totalBytes = totalBytes,
                    verifiedSha256 = false,
                    message = "Downloading $safeName$pctLabel..."
                  )
                }
              }
              fos.flush()
              fos.fd.sync()
            }
          }
        } finally {
          activeConn.disconnect()
        }

        emitOtaProgress(
          phase = "verifying",
          assetName = safeName,
          receivedBytes = downloadedBytes,
          totalBytes = maxOf(totalBytes, downloadedBytes),
          verifiedSha256 = false,
          message = "SHA-256 verifying $safeName..."
        )

        val actualHex = bytesToHexLower(sha256.digest())
        if (actualHex != expectedHex) {
          runCatching { partFile.delete() }
          val errMsg = "SHA-256 mismatch for $safeName (expected ${expectedHex.take(12)}..., got ${actualHex.take(12)}...); tampered package deleted"
          emitOtaProgress("error", safeName, downloadedBytes, totalBytes, false, errMsg, error = errMsg, sha256Actual = actualHex)
          return@execute
        }

        if (!verifyValidApkZipHeader(partFile)) {
          runCatching { partFile.delete() }
          val errMsg = "Downloaded file for $safeName is not a valid APK archive; deleted"
          emitOtaProgress("error", safeName, downloadedBytes, totalBytes, false, errMsg, error = errMsg)
          return@execute
        }

        if (!partFile.renameTo(finalFile)) {
          partFile.copyTo(finalFile, overwrite = true)
          partFile.delete()
        }

        // Fail closed if downloaded APK has no valid signing certificate (`archiveCerts.isEmpty()`)
        val certInspection = inspectApkSigningCertificates(finalFile)
        if (!certInspection.validSignedArchive || certInspection.archiveCertDigests.isEmpty()) {
          runCatching { finalFile.delete() }
          val errMsg = "Rejected APK update $safeName: package has no valid Android v2/v3 signing certificate; deleted"
          emitOtaProgress("error", safeName, downloadedBytes, totalBytes, false, errMsg, error = errMsg)
          return@execute
        }

        val installedCertDigests = certInspection.installedCertDigests
        val isOfficialReleaseCert = certInspection.archiveCertDigests.contains(EXPECTED_RELEASE_CERT_SHA256)

        // Production release build already signed with EXPECTED_RELEASE_CERT_SHA256 must fail closed
        // immediately if the downloaded APK is not signed by the official AGORA98 release key.
        if (!BuildConfig.DEBUG &&
            installedCertDigests.contains(EXPECTED_RELEASE_CERT_SHA256) &&
            !isOfficialReleaseCert) {
          pendingInstallApkFile = null
          pendingInstallVerifiedSha = false
          runCatching { finalFile.delete() }
          val errMsg =
            "Rejected APK update $safeName: signing certificate mismatch with official AGORA98 release key; deleted"
          emitOtaProgress(
            phase = "error",
            assetName = safeName,
            receivedBytes = downloadedBytes,
            totalBytes = maxOf(totalBytes, downloadedBytes),
            verifiedSha256 = false,
            message = errMsg,
            error = errMsg,
            sha256Actual = actualHex
          )
          return@execute
        }

        pendingInstallApkFile = finalFile
        pendingInstallVerifiedSha = true

        // When installed build uses a legacy non-official signing certificate or is a debug build,
        // hold cleanly at `phase = "ready"` advising a 1-tap `.nt98key` Recovery Kit export before
        // launching one-time certificate migration instead of auto-firing an OS conflict dialog.
        if (!certInspection.signatureMatchesInstalled) {
          val certLabel = if (isOfficialReleaseCert) "official AGORA98 release key" else "different signing certificate"
          val holdMsg =
            "Verified SHA-256 for $safeName ($certLabel). Because your installed build uses an older/debug signing key, export a 1-tap Encrypted .nt98key Recovery Kit in Settings -> Profile first, then tap Install Verified Update for one-time certificate migration."
          emitOtaProgress(
            phase = "ready",
            assetName = safeName,
            receivedBytes = downloadedBytes,
            totalBytes = maxOf(totalBytes, downloadedBytes),
            verifiedSha256 = true,
            message = holdMsg,
            sha256Actual = actualHex,
            certMigrationHold = true
          )
          return@execute
        }

        emitOtaProgress(
          phase = "ready",
          assetName = safeName,
          receivedBytes = downloadedBytes,
          totalBytes = maxOf(totalBytes, downloadedBytes),
          verifiedSha256 = true,
          message = "Verified SHA-256 for $safeName — launching Android Package Installer...",
          sha256Actual = actualHex
        )

        runOnUiThread {
          launchOrRequestApkInstall(finalFile, verifiedSha256 = true, extraNote = null)
        }
      } catch (err: Throwable) {
        runCatching { partFile.delete() }
        val msg = "Android OTA download failed: ${err.message ?: err.javaClass.simpleName}"
        Log.e(TAG, msg, err)
        emitOtaProgress("error", safeName, 0L, 0L, false, msg, error = msg)
      } finally {
        otaInProgress = false
      }
    }

    return JSONObject()
      .put("ok", true)
      .put("started", true)
      .put("assetName", safeName)
      .toString()
  }

  internal fun installPendingApkInternal(): Boolean {
    val apk = pendingInstallApkFile ?: return false
    if (!apk.isFile) return false
    synchronized(pendingInstallLock) {
      val nowMs = SystemClock.elapsedRealtime()
      if (lastPendingInstallInvokeRealtimeMs != 0L &&
          nowMs - lastPendingInstallInvokeRealtimeMs < PENDING_INSTALL_DEBOUNCE_MS) {
        return true
      }
      lastPendingInstallInvokeRealtimeMs = nowMs
    }
    runOnUiThread {
      launchOrRequestApkInstall(apk, pendingInstallVerifiedSha, extraNote = null)
    }
    return true
  }

  private fun maybeResumePendingApkInstall() {
    if (!awaitingUnknownSourcesGrant) return
    val apk = pendingInstallApkFile ?: return
    if (!apk.isFile) {
      awaitingUnknownSourcesGrant = false
      return
    }
    if (packageManager.canRequestPackageInstalls()) {
      awaitingUnknownSourcesGrant = false
      launchPackageInstallerActionView(apk, pendingInstallVerifiedSha, extraNote = null)
    }
  }

  private fun launchOrRequestApkInstall(apkFile: File, verifiedSha256: Boolean, extraNote: String?) {
    if (!apkFile.isFile) return
    if (!packageManager.canRequestPackageInstalls()) {
      awaitingUnknownSourcesGrant = true
      pendingInstallApkFile = apkFile
      pendingInstallVerifiedSha = verifiedSha256
      val msg = "Enable 'Install unknown apps' for AGORA98 — installation will continue automatically when you return."
      emitOtaProgress(
        phase = "permission_required",
        assetName = apkFile.name,
        receivedBytes = apkFile.length(),
        totalBytes = apkFile.length(),
        verifiedSha256 = verifiedSha256,
        message = msg
      )
      runCatching {
        val settingsIntent = Intent(
          Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
          Uri.parse("package:$packageName")
        ).apply {
          addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        startActivity(settingsIntent)
      }.onFailure { err ->
        awaitingUnknownSourcesGrant = false
        val errMsg = "Unable to open Install Unknown Apps settings: ${err.message}"
        emitOtaProgress("error", apkFile.name, apkFile.length(), apkFile.length(), verifiedSha256, errMsg, error = errMsg)
      }
      return
    }

    awaitingUnknownSourcesGrant = false
    launchPackageInstallerActionView(apkFile, verifiedSha256, extraNote)
  }

  private fun launchPackageInstallerActionView(apkFile: File, verifiedSha256: Boolean, extraNote: String?) {
    runCatching {
      val contentUri = FileProvider.getUriForFile(this, "$packageName.fileprovider", apkFile)
      val installIntent = Intent(Intent.ACTION_VIEW).apply {
        setDataAndType(contentUri, "application/vnd.android.package-archive")
        putExtra(Intent.EXTRA_NOT_UNKNOWN_SOURCE, true)
        addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
      }
      startActivity(installIntent)
      val doneMsg = if (!extraNote.isNullOrBlank()) {
        "Launched Android Package Installer for ${apkFile.name} (SHA-256 verified). $extraNote"
      } else {
        "Launched Android Package Installer for ${apkFile.name} (SHA-256 verified)"
      }
      emitOtaProgress(
        phase = "done",
        assetName = apkFile.name,
        receivedBytes = apkFile.length(),
        totalBytes = apkFile.length(),
        verifiedSha256 = verifiedSha256,
        message = doneMsg
      )
    }.onFailure { err ->
      val errMsg = "Unable to launch Android Package Installer: ${err.message}"
      Log.e(TAG, errMsg, err)
      emitOtaProgress("error", apkFile.name, apkFile.length(), apkFile.length(), verifiedSha256, errMsg, error = errMsg)
    }
  }

  /* ========================================================================
     Native OS Screen + Isolated App/Game Audio Capture (MediaProjection +
     AudioPlaybackCapture Excluding NT98 UID) & Hardware Eco Profiler
     ======================================================================== */

  private fun queryDisplayDimensionsAndDpi(): Triple<Int, Int, Int> {
    val dpi = resources.displayMetrics.densityDpi.coerceAtLeast(160)
    return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
      val bounds = windowManager.currentWindowMetrics.bounds
      Triple(
        bounds.width().coerceAtLeast(320),
        bounds.height().coerceAtLeast(240),
        dpi
      )
    } else {
      val dm = resources.displayMetrics
      Triple(
        dm.widthPixels.coerceAtLeast(320),
        dm.heightPixels.coerceAtLeast(240),
        dpi
      )
    }
  }

  private fun resolveCaptureDimensions(reqW: Int, reqH: Int, dispW: Int, dispH: Int): Pair<Int, Int> {
    val maxLong = if (reqW > 0 && reqH > 0) maxOf(reqW, reqH).coerceIn(320, 3840) else 1280
    val maxShort = if (reqW > 0 && reqH > 0) minOf(reqW, reqH).coerceIn(180, 2160) else 720
    val boxW = if (dispW >= dispH) maxLong else maxShort
    val boxH = if (dispW >= dispH) maxShort else maxLong
    val scale = minOf(
      1.0,
      boxW.toDouble() / dispW.coerceAtLeast(1).toDouble(),
      boxH.toDouble() / dispH.coerceAtLeast(1).toDouble()
    )
    val w = ((dispW * scale).toInt().coerceIn(160, 3840)) and 1.inv()
    val h = ((dispH * scale).toInt().coerceIn(160, 2160)) and 1.inv()
    return Pair(w.coerceAtLeast(160), h.coerceAtLeast(160))
  }

  private fun dispatchScreenCaptureStateToWebView(detail: JSONObject) {
    val payload = detail.toString()
    val js = "window.dispatchEvent(new CustomEvent('nt98:android-screen-capture-state',{detail:$payload}));"
    runOnUiThread {
      appWebView?.evaluateJavascript(js, null)
    }
  }

  internal fun listNativeCaptureTargetsJsonInternal(): String {
    val (dispW, dispH, _) = queryDisplayDimensionsAndDpi()
    val target = JSONObject().apply {
      put("id", "display:android-main")
      put("kind", "display")
      put("title", "Android Screen + App Audio (Echo-Excluded)")
      put("appName", "Android System")
      put("pid", JSONObject.NULL)
      put("width", dispW)
      put("height", dispH)
      put("supportsIsolatedAudio", true)
      put("backend", "MediaProjection+AudioPlaybackCapture")
    }
    return JSONArray().put(target).toString()
  }

  internal fun startNativeScreenAudioCaptureInternal(
    width: Int,
    height: Int,
    fps: Int,
    captureAudio: Boolean
  ): String {
    val mpm = getSystemService(Context.MEDIA_PROJECTION_SERVICE) as? MediaProjectionManager
    if (mpm == null) {
      return JSONObject().apply {
        put("ok", false)
        put("status", "error")
        put("error", "MediaProjectionManager unavailable on this Android device")
      }.toString()
    }

    // Android 14+ forbids reusing MediaProjection consent tokens; cleanly stop any prior session first.
    stopNativeScreenAudioCaptureInternal(notifyWebView = false, reason = "restarting")

    val (dispW, dispH, dpi) = queryDisplayDimensionsAndDpi()
    val (clampedW, clampedH) = resolveCaptureDimensions(width, height, dispW, dispH)
    val clampedFps = (if (fps > 0) fps else 30).coerceIn(5, 60)
    val sessionId = "android-mp-${System.currentTimeMillis()}-${captureSessionSeq.incrementAndGet()}"

    val request = PendingScreenCaptureRequest(
      sessionId = sessionId,
      width = clampedW,
      height = clampedH,
      fps = clampedFps,
      captureAudio = captureAudio,
      dpi = dpi
    )
    synchronized(captureLifecycleLock) {
      pendingScreenCaptureRequest = request
      activeCaptureSessionId = sessionId
      activeCaptureWidth = clampedW
      activeCaptureHeight = clampedH
      activeCaptureFps = clampedFps
      activeCaptureAudioEnabled = false
    }

    runOnUiThread {
      runCatching {
        val consentIntent = mpm.createScreenCaptureIntent()
        mediaProjectionLauncher.launch(consentIntent)
      }.onFailure { err ->
        Log.e(TAG, "Failed launching MediaProjection consent intent: $err")
        synchronized(captureLifecycleLock) {
          if (pendingScreenCaptureRequest?.sessionId == sessionId) {
            pendingScreenCaptureRequest = null
          }
        }
        dispatchScreenCaptureStateToWebView(
          JSONObject().apply {
            put("ok", false)
            put("status", "error")
            put("sessionId", sessionId)
            put("error", "Unable to launch Android screen capture prompt: ${err.message}")
          }
        )
      }
    }

    return JSONObject().apply {
      put("ok", true)
      put("status", "pending_permission")
      put("sessionId", sessionId)
      put("actualWidth", clampedW)
      put("actualHeight", clampedH)
      put("targetFps", clampedFps)
      put("audioActive", false)
      put("audioSampleRate", CAPTURE_AUDIO_SAMPLE_RATE)
      put("audioChannels", CAPTURE_AUDIO_CHANNELS)
      put("backend", "MediaProjection+AudioPlaybackCapture")
      put("note", "Awaiting Android MediaProjection user consent")
    }.toString()
  }

  private fun handleMediaProjectionActivityResult(resultCode: Int, data: Intent?) {
    val req = synchronized(captureLifecycleLock) {
      val pending = pendingScreenCaptureRequest
      pendingScreenCaptureRequest = null
      pending
    } ?: return

    if (resultCode != Activity.RESULT_OK || data == null) {
      dispatchScreenCaptureStateToWebView(
        JSONObject().apply {
          put("ok", false)
          put("status", "denied")
          put("sessionId", req.sessionId)
          put("error", "User declined Android screen capture consent")
        }
      )
      return
    }

    // CRITICAL Android 14/15/16 sequence:
    // 1. User granted consent (`RESULT_OK`).
    // 2. Upgrade Nt98VoiceForegroundService with `hasMediaProjection = true` and WAIT for
    //    `ServiceCompat.startForeground(..., FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION)` to finish.
    // 3. ONLY THEN invoke `MediaProjectionManager.getMediaProjection(resultCode, data)`.
    val fgsTitle = if (callActive) activeCallTitle else "NT98 Screen & Audio Share"
    Nt98VoiceForegroundService.startForMediaProjection(this, fgsTitle) { fgsReady ->
      if (!fgsReady) {
        dispatchScreenCaptureStateToWebView(
          JSONObject().apply {
            put("ok", false)
            put("status", "error")
            put("sessionId", req.sessionId)
            put("error", "Foreground service failed to enter mediaProjection type")
          }
        )
        return@startForMediaProjection
      }
      beginMediaProjectionSessionInternal(req, resultCode, data)
    }
  }

  private fun beginMediaProjectionSessionInternal(
    req: PendingScreenCaptureRequest,
    resultCode: Int,
    data: Intent
  ) {
    val mpm = getSystemService(Context.MEDIA_PROJECTION_SERVICE) as? MediaProjectionManager
    if (mpm == null) {
      dispatchScreenCaptureStateToWebView(
        JSONObject().apply {
          put("ok", false)
          put("status", "error")
          put("sessionId", req.sessionId)
          put("error", "MediaProjectionManager unavailable")
        }
      )
      return
    }

    var audioStarted = false
    var audioNote = ""
    val startedOk = synchronized(captureLifecycleLock) {
      runCatching {
        val projection = mpm.getMediaProjection(resultCode, data)
          ?: error("MediaProjectionManager.getMediaProjection returned null")

        val thread = HandlerThread("nt98-screen-capture").apply { start() }
        val handler = Handler(thread.looper)

        val callback = object : MediaProjection.Callback() {
          override fun onStop() {
            Log.i(TAG, "MediaProjection stopped by system for session ${req.sessionId}")
            stopNativeScreenAudioCaptureInternal(notifyWebView = true, reason = "system_revoked")
          }
        }
        // Mandatory on Android 14+ BEFORE createVirtualDisplay()!
        projection.registerCallback(callback, handler)

        val frameBytes = req.width * req.height * 4
        val tilesX = (req.width + CAPTURE_TILE_SIZE - 1) / CAPTURE_TILE_SIZE
        val tilesY = (req.height + CAPTURE_TILE_SIZE - 1) / CAPTURE_TILE_SIZE
        val totalTiles = (tilesX * tilesY).coerceAtLeast(1)

        synchronized(captureFrameLock) {
          captureWriteBuffer = ByteArray(frameBytes)
          captureReadyBuffer = ByteArray(frameBytes)
          captureReadyByteLen = 0
          captureLatestFrameSeq = 0L
          captureLatestDirtyRatioBp = 0
          captureSkippedStaticFrames = 0L
          captureLatestCpuUs = 0L
          capturePrevTileHashes = LongArray(totalTiles)
          captureCurrTileHashes = LongArray(totalTiles)
          captureHasPrevFrame = false
          captureLastAcceptedFrameNs = 0L
          captureMinFrameIntervalNs = (1_000_000_000L / req.fps.coerceIn(5, 60)).coerceAtLeast(16_000_000L)
        }
        capturePcmRing.clear()

        val imageReader = ImageReader.newInstance(
          req.width,
          req.height,
          PixelFormat.RGBA_8888,
          2
        )
        imageReader.setOnImageAvailableListener({ reader ->
          onCaptureImageAvailable(reader)
        }, handler)

        val virtualDisplay = projection.createVirtualDisplay(
          "nt98-screen-capture",
          req.width,
          req.height,
          req.dpi,
          DisplayManager.VIRTUAL_DISPLAY_FLAG_AUTO_MIRROR,
          imageReader.surface,
          null,
          handler
        )

        activeMediaProjection = projection
        activeMediaProjectionCallback = callback
        activeImageReader = imageReader
        activeVirtualDisplay = virtualDisplay
        captureHandlerThread = thread
        captureHandler = handler
        activeCaptureSessionId = req.sessionId
        activeCaptureWidth = req.width
        activeCaptureHeight = req.height
        activeCaptureFps = req.fps
        nativeScreenCaptureActive = true

        if (req.captureAudio) {
          val (ok, note) = startAudioPlaybackCaptureLocked(projection)
          audioStarted = ok
          audioNote = note
        }
        activeCaptureAudioEnabled = audioStarted
        true
      }.onFailure { err ->
        Log.e(TAG, "Failed initializing MediaProjection session ${req.sessionId}: $err", err)
        dispatchScreenCaptureStateToWebView(
          JSONObject().apply {
            put("ok", false)
            put("status", "error")
            put("sessionId", req.sessionId)
            put("error", "MediaProjection startup failed: ${err.message ?: err.javaClass.simpleName}")
          }
        )
      }.getOrDefault(false)
    }

    if (!startedOk) {
      stopNativeScreenAudioCaptureInternal(notifyWebView = false, reason = "startup_failed")
      return
    }

    dispatchScreenCaptureStateToWebView(
      JSONObject().apply {
        put("ok", true)
        put("status", "active")
        put("sessionId", req.sessionId)
        put("actualWidth", req.width)
        put("actualHeight", req.height)
        put("targetFps", req.fps)
        put("audioActive", audioStarted)
        put("audioSampleRate", CAPTURE_AUDIO_SAMPLE_RATE)
        put("audioChannels", CAPTURE_AUDIO_CHANNELS)
        put("backend", "MediaProjection+AudioPlaybackCapture")
        if (audioNote.isNotEmpty()) put("note", audioNote)
      }
    )
  }

  @SuppressLint("MissingPermission")
  private fun startAudioPlaybackCaptureLocked(projection: MediaProjection): Pair<Boolean, String> {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) {
      return Pair(false, "AudioPlaybackCapture requires Android 10 (API 29)+")
    }
    if (!hasRecordAudioPermission()) {
      return Pair(false, "RECORD_AUDIO permission not granted; video-only capture active")
    }
    return runCatching {
      val playbackConfig = AudioPlaybackCaptureConfiguration.Builder(projection)
        .addMatchingUsage(AudioAttributes.USAGE_MEDIA)
        .addMatchingUsage(AudioAttributes.USAGE_GAME)
        .addMatchingUsage(AudioAttributes.USAGE_UNKNOWN)
        .excludeUid(Process.myUid())
        .build()

      val audioFormat = AudioFormat.Builder()
        .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
        .setSampleRate(CAPTURE_AUDIO_SAMPLE_RATE)
        .setChannelMask(AudioFormat.CHANNEL_IN_STEREO)
        .build()

      val minBufBytes = AudioRecord.getMinBufferSize(
        CAPTURE_AUDIO_SAMPLE_RATE,
        AudioFormat.CHANNEL_IN_STEREO,
        AudioFormat.ENCODING_PCM_16BIT
      ).coerceAtLeast(CAPTURE_AUDIO_CHUNK_BYTES)

      val record = AudioRecord.Builder()
        .setAudioFormat(audioFormat)
        .setBufferSizeInBytes(maxOf(minBufBytes * 2, CAPTURE_AUDIO_CHUNK_BYTES * 4))
        .setAudioPlaybackCaptureConfig(playbackConfig)
        .build()

      if (record.state != AudioRecord.STATE_INITIALIZED) {
        runCatching { record.release() }
        return Pair(false, "AudioRecord failed to initialize for AudioPlaybackCapture")
      }

      record.startRecording()
      activeAudioRecord = record
      audioCaptureRunning.set(true)

      val thread = Thread({
        runCatching { Process.setThreadPriority(Process.THREAD_PRIORITY_AUDIO) }
        val readBuf = ByteArray(CAPTURE_AUDIO_CHUNK_BYTES)
        while (audioCaptureRunning.get()) {
          val n = runCatching {
            record.read(readBuf, 0, readBuf.size, AudioRecord.READ_BLOCKING)
          }.getOrDefault(-1)
          if (n > 0) {
            capturePcmRing.write(readBuf, n)
          } else if (n < 0) {
            break
          }
        }
      }, "nt98-playback-audio").apply {
        isDaemon = true
        start()
      }
      audioCaptureThread = thread
      Pair(true, "AudioPlaybackCapture active (48kHz stereo, NT98 UID excluded)")
    }.getOrElse { err ->
      Log.w(TAG, "AudioPlaybackCapture unavailable; continuing video-only: $err")
      Pair(false, "AudioPlaybackCapture unavailable: ${err.message ?: err.javaClass.simpleName}")
    }
  }

  private fun onCaptureImageAvailable(reader: ImageReader) {
    val image = runCatching { reader.acquireLatestImage() }.getOrNull() ?: return
    val startNs = System.nanoTime()
    try {
      if (!nativeScreenCaptureActive) return
      if (captureLastAcceptedFrameNs != 0L &&
        (startNs - captureLastAcceptedFrameNs) < captureMinFrameIntervalNs
      ) {
        return
      }
      val planes = image.planes
      if (planes.isEmpty()) return
      val plane = planes[0]
      val buffer = plane.buffer ?: return
      val width = image.width
      val height = image.height
      if (width <= 0 || height <= 0) return

      val pixelStride = plane.pixelStride
      val rowStride = plane.rowStride
      val limit = buffer.limit()
      val requiredMinBytes = (height - 1) * rowStride + width * pixelStride
      if (pixelStride < 4 || rowStride < width * pixelStride || limit < requiredMinBytes) {
        return
      }

      val tilesX = (width + CAPTURE_TILE_SIZE - 1) / CAPTURE_TILE_SIZE
      val tilesY = (height + CAPTURE_TILE_SIZE - 1) / CAPTURE_TILE_SIZE
      val totalTiles = (tilesX * tilesY).coerceAtLeast(1)

      val currHashes = captureCurrTileHashes?.takeIf { it.size == totalTiles }
        ?: LongArray(totalTiles).also { captureCurrTileHashes = it }
      val prevHashes = capturePrevTileHashes?.takeIf { it.size == totalTiles }
        ?: LongArray(totalTiles).also {
          capturePrevTileHashes = it
          captureHasPrevFrame = false
        }

      var dirtyTiles = 0
      var tileIdx = 0
      for (ty in 0 until tilesY) {
        val y0 = ty * CAPTURE_TILE_SIZE
        val y1 = minOf(height, y0 + CAPTURE_TILE_SIZE)
        for (tx in 0 until tilesX) {
          val x0 = tx * CAPTURE_TILE_SIZE
          val x1 = minOf(width, x0 + CAPTURE_TILE_SIZE)
          var hash = FNV_OFFSET_BASIS_64
          var y = y0
          while (y < y1) {
            val rowBase = y * rowStride
            var x = x0
            while (x < x1) {
              val off = rowBase + x * pixelStride
              if (off + 4 <= limit) {
                val px = buffer.getInt(off).toLong() and 0xFFFFFFFFL
                hash = (hash xor px) * FNV_PRIME_64
              }
              x += CAPTURE_TILE_SAMPLE_STRIDE
            }
            y += CAPTURE_TILE_SAMPLE_STRIDE
          }
          currHashes[tileIdx] = hash
          if (!captureHasPrevFrame || prevHashes[tileIdx] != hash) {
            dirtyTiles += 1
          }
          tileIdx += 1
        }
      }

      captureLastAcceptedFrameNs = startNs
      val dirtyRatioBp = ((dirtyTiles.toLong() * 10_000L) / totalTiles.toLong()).toInt().coerceIn(0, 10_000)

      // Static-screen zero-alloc fast path: skip RGBA copy & base64 allocation completely.
      if (captureHasPrevFrame && dirtyTiles == 0) {
        val elapsedUs = ((System.nanoTime() - startNs) / 1_000L).coerceAtLeast(1L)
        synchronized(captureFrameLock) {
          captureSkippedStaticFrames += 1L
          captureLatestCpuUs = elapsedUs
        }
        return
      }

      System.arraycopy(currHashes, 0, prevHashes, 0, totalTiles)
      captureHasPrevFrame = true

      val rowBytes = width * 4
      val frameBytes = rowBytes * height
      val writeBuf = captureWriteBuffer?.takeIf { it.size == frameBytes }
        ?: ByteArray(frameBytes).also { captureWriteBuffer = it }

      if (pixelStride == 4 && rowStride == rowBytes) {
        buffer.position(0)
        buffer.get(writeBuf, 0, frameBytes)
      } else if (pixelStride == 4) {
        for (y in 0 until height) {
          buffer.position(y * rowStride)
          buffer.get(writeBuf, y * rowBytes, rowBytes)
        }
      } else {
        var dst = 0
        for (y in 0 until height) {
          val rowBase = y * rowStride
          for (x in 0 until width) {
            val off = rowBase + x * pixelStride
            writeBuf[dst++] = buffer.get(off)
            writeBuf[dst++] = buffer.get(off + 1)
            writeBuf[dst++] = buffer.get(off + 2)
            writeBuf[dst++] = buffer.get(off + 3)
          }
        }
      }

      val elapsedUs = ((System.nanoTime() - startNs) / 1_000L).coerceAtLeast(1L)
      synchronized(captureFrameLock) {
        val oldReady = captureReadyBuffer
        captureReadyBuffer = writeBuf
        captureWriteBuffer = if (oldReady != null && oldReady.size == frameBytes) {
          oldReady
        } else {
          ByteArray(frameBytes)
        }
        captureReadyByteLen = frameBytes
        captureLatestFrameSeq += 1L
        captureLatestDirtyRatioBp = dirtyRatioBp
        captureLatestCpuUs = elapsedUs
      }
    } catch (err: Throwable) {
      Log.w(TAG, "ImageReader frame processing error: $err")
    } finally {
      runCatching { image.close() }
    }
  }

  internal fun pollNativeScreenAudioPacketInternal(lastFrameSeq: Long): String {
    val pcmBytes = if (nativeScreenCaptureActive) capturePcmRing.drain() else EMPTY_BYTES
    val audioFrames = pcmBytes.size / 4
    val audioB64: Any = if (pcmBytes.isNotEmpty()) {
      Base64.encodeToString(pcmBytes, Base64.NO_WRAP)
    } else {
      JSONObject.NULL
    }

    if (!nativeScreenCaptureActive) {
      val pending = pendingScreenCaptureRequest
      val status = if (pending != null) "pending_permission" else "stopped"
      return JSONObject().apply {
        put("status", status)
        put("frameSeq", lastFrameSeq)
        put("width", activeCaptureWidth)
        put("height", activeCaptureHeight)
        put("format", "rgba8")
        put("dirtyRatioBp", 0)
        put("frameBase64", JSONObject.NULL)
        put("audioPcmS16LeBase64", JSONObject.NULL)
        put("audioFrames", 0)
        put("skippedStaticFrames", 0L)
        put("captureCpuUs", 0L)
      }.toString()
    }

    val width = activeCaptureWidth
    val height = activeCaptureHeight
    var status = "unchanged"
    var frameSeq: Long
    var dirtyRatioBp = 0
    var frameB64: Any = JSONObject.NULL
    var skippedStatic: Long
    var cpuUs: Long

    synchronized(captureFrameLock) {
      frameSeq = captureLatestFrameSeq
      skippedStatic = captureSkippedStaticFrames
      cpuUs = captureLatestCpuUs
      val readyBuf = captureReadyBuffer
      if (readyBuf != null && captureReadyByteLen > 0 && captureLatestFrameSeq > lastFrameSeq) {
        status = "frame"
        dirtyRatioBp = captureLatestDirtyRatioBp
        frameB64 = Base64.encodeToString(readyBuf, 0, captureReadyByteLen, Base64.NO_WRAP)
      }
    }

    return JSONObject().apply {
      put("status", status)
      put("frameSeq", frameSeq)
      put("width", width)
      put("height", height)
      put("format", "rgba8")
      put("dirtyRatioBp", dirtyRatioBp)
      put("frameBase64", frameB64)
      put("audioPcmS16LeBase64", audioB64)
      put("audioFrames", audioFrames)
      put("skippedStaticFrames", skippedStatic)
      put("captureCpuUs", cpuUs)
    }.toString()
  }

  /**
   * Lock-free 20ms independent audio-only drain for Android `AudioPlaybackCapture` so stereo 48kHz
   * game/app audio never waits on `ImageReader` RGBA Base64 video frame serialization.
   */
  internal fun pollNativeScreenAudioOnlyPacketInternal(): String {
    if (!nativeScreenCaptureActive) {
      val status = if (pendingScreenCaptureRequest != null) "pending_permission" else "stopped"
      return JSONObject().apply {
        put("status", status)
        put("audioPcmS16LeBase64", JSONObject.NULL)
        put("audioFrames", 0)
      }.toString()
    }
    val pcmBytes = capturePcmRing.drain()
    val audioFrames = pcmBytes.size / 4
    val audioB64: Any = if (pcmBytes.isNotEmpty()) {
      Base64.encodeToString(pcmBytes, Base64.NO_WRAP)
    } else {
      JSONObject.NULL
    }
    return JSONObject().apply {
      put("status", if (audioFrames > 0) "pcm" else "empty")
      put("audioPcmS16LeBase64", audioB64)
      put("audioFrames", audioFrames)
    }.toString()
  }

  internal fun stopNativeScreenAudioCaptureInternal(
    notifyWebView: Boolean = true,
    reason: String = "stopped"
  ): Boolean {
    var hadActiveOrPending: Boolean
    var stoppedSessionId: String?
    var audioRecordToRelease: AudioRecord?
    var audioThreadToJoin: Thread?
    var virtualDisplayToRelease: VirtualDisplay?
    var imageReaderToClose: ImageReader?
    var projectionToStop: MediaProjection?
    var callbackToUnregister: MediaProjection.Callback?
    var handlerThreadToQuit: HandlerThread?

    synchronized(captureLifecycleLock) {
      hadActiveOrPending = nativeScreenCaptureActive || pendingScreenCaptureRequest != null
      stoppedSessionId = activeCaptureSessionId ?: pendingScreenCaptureRequest?.sessionId
      nativeScreenCaptureActive = false
      pendingScreenCaptureRequest = null
      activeCaptureAudioEnabled = false
      activeCaptureSessionId = null

      audioCaptureRunning.set(false)
      audioRecordToRelease = activeAudioRecord
      activeAudioRecord = null
      audioThreadToJoin = audioCaptureThread
      audioCaptureThread = null

      virtualDisplayToRelease = activeVirtualDisplay
      activeVirtualDisplay = null
      imageReaderToClose = activeImageReader
      activeImageReader = null
      projectionToStop = activeMediaProjection
      activeMediaProjection = null
      callbackToUnregister = activeMediaProjectionCallback
      activeMediaProjectionCallback = null
      handlerThreadToQuit = captureHandlerThread
      captureHandlerThread = null
      captureHandler = null
    }

    audioRecordToRelease?.let { rec ->
      runCatching {
        if (rec.recordingState == AudioRecord.RECORDSTATE_RECORDING) {
          rec.stop()
        }
      }
      runCatching { rec.release() }
    }
    audioThreadToJoin?.let { t ->
      runCatching { t.join(250L) }
    }
    capturePcmRing.clear()

    virtualDisplayToRelease?.let { vd ->
      runCatching { vd.release() }
    }
    imageReaderToClose?.let { reader ->
      runCatching { reader.setOnImageAvailableListener(null, null) }
      runCatching { reader.close() }
    }
    projectionToStop?.let { proj ->
      callbackToUnregister?.let { cb ->
        runCatching { proj.unregisterCallback(cb) }
      }
      runCatching { proj.stop() }
    }
    handlerThreadToQuit?.let { ht ->
      runCatching { ht.quitSafely() }
    }

    synchronized(captureFrameLock) {
      captureWriteBuffer = null
      captureReadyBuffer = null
      captureReadyByteLen = 0
      capturePrevTileHashes = null
      captureCurrTileHashes = null
      captureHasPrevFrame = false
      captureLatestFrameSeq = 0L
      captureLatestDirtyRatioBp = 0
      captureSkippedStaticFrames = 0L
      captureLatestCpuUs = 0L
      captureLastAcceptedFrameNs = 0L
    }

    // Downgrade or stop FGS cleanly: never keep MEDIA_PROJECTION active after capture ends.
    if (Nt98VoiceForegroundService.isUsingMediaProjectionType) {
      if (callActive) {
        Nt98VoiceForegroundService.start(
          this,
          activeCallTitle,
          screenShare = false,
          hasMediaProjection = false
        )
      } else {
        Nt98VoiceForegroundService.stop(this)
      }
    }

    if (notifyWebView && hadActiveOrPending) {
      dispatchScreenCaptureStateToWebView(
        JSONObject().apply {
          put("ok", true)
          put("status", "stopped")
          if (!stoppedSessionId.isNullOrEmpty()) put("sessionId", stoppedSessionId)
          put("reason", reason)
        }
      )
    }
    return hadActiveOrPending
  }

  internal fun getHardwareEcoProfileJsonInternal(): String {
    val am = getSystemService(Context.ACTIVITY_SERVICE) as? ActivityManager
    val memInfo = ActivityManager.MemoryInfo()
    val totalRamMb: Long = runCatching {
      if (am != null) {
        am.getMemoryInfo(memInfo)
        (memInfo.totalMem / (1024L * 1024L)).coerceAtLeast(512L)
      } else {
        4096L
      }
    }.getOrDefault(4096L)

    val logicalCores = Runtime.getRuntime().availableProcessors().coerceAtLeast(1)
    val isLowRamDevice = runCatching { am?.isLowRamDevice == true }.getOrDefault(false)
    // On Android smartphones, 6-8 GB RAM is mainstream flagship/midrange silicon capable of 1080p60+
    // hardware MediaCodec decode; reserve Eco Mode recommendation for <= 4.2 GB RAM or <= 4 cores.
    val recommendedEcoMode = isLowRamDevice || totalRamMb <= 4200L || logicalCores <= 4
    val maxRecommendedDecodeFps = when {
      isLowRamDevice || totalRamMb <= 3072L || logicalCores <= 2 -> 30
      else -> 60
    }
    val chatDomWindowSize = when {
      isLowRamDevice || totalRamMb <= 4200L -> 60
      recommendedEcoMode -> 80
      else -> 120
    }

    return JSONObject().apply {
      put("totalRamMb", totalRamMb)
      put("logicalCores", logicalCores)
      put("recommendedEcoMode", recommendedEcoMode)
      put("maxRecommendedDecodeFps", maxRecommendedDecodeFps)
      put("chatDomWindowSize", chatDomWindowSize)
    }.toString()
  }

  /* ========================================================================
     JavaScript Interface (`window.__NT98_ANDROID__`)
     ======================================================================== */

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
    fun setCallRinging(ringing: Boolean, title: String?, callerHandle: String?) {
      activity.updateCallRingingState(ringing, title, callerHandle)
    }

    @Keep
    @JavascriptInterface
    fun setCallRinging(ringing: Boolean) {
      activity.updateCallRingingState(ringing, null, null)
    }

    @Keep
    @JavascriptInterface
    fun consumePendingCallActionJson(): String = activity.consumePendingCallActionJsonInternal()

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
    fun requestBluetoothPermission(): Boolean =
      activity.ensureBluetoothConnectPermissionIfNeeded(null)

    @Keep
    @JavascriptInterface
    fun areNotificationsEnabled(): Boolean = activity.areNotificationsEnabledInternal()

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

    @Keep
    @JavascriptInterface
    fun readIdentityVaultJson(): String = activity.readIdentityVaultInternal()

    @Keep
    @JavascriptInterface
    fun writeIdentityVaultJson(payloadJson: String?): Boolean =
      activity.writeIdentityVaultInternal(payloadJson)

    @Keep
    @JavascriptInterface
    fun clearIdentityVault(): Boolean = activity.clearIdentityVaultInternal()

    @Keep
    @JavascriptInterface
    fun openP2pMediaStoreTarget(
      transferId: String?,
      fileName: String?,
      expectedBytes: Long
    ): String = activity.openP2pMediaStoreTargetInternal(transferId, fileName, expectedBytes)

    @Keep
    @JavascriptInterface
    fun writeP2pMediaStoreChunk(
      targetId: String?,
      chunkIndex: Int,
      chunkB64: String?
    ): String = activity.writeP2pMediaStoreChunkInternal(targetId, chunkIndex, chunkB64)

    @Keep
    @JavascriptInterface
    fun writeP2pMediaStoreChunkAt(
      targetId: String?,
      chunkIndex: Int,
      byteOffset: Long,
      chunkB64: String?
    ): String = activity.writeP2pMediaStoreChunkAtInternal(targetId, chunkIndex, byteOffset, chunkB64)

    @Keep
    @JavascriptInterface
    fun finishP2pMediaStoreTarget(targetId: String?): String =
      activity.finishP2pMediaStoreTargetInternal(targetId)

    @Keep
    @JavascriptInterface
    fun abortP2pMediaStoreTarget(targetId: String?): Boolean =
      activity.abortP2pMediaStoreTargetInternal(targetId)

    @Keep
    @JavascriptInterface
    fun saveRecoveryKitToDownloads(fileName: String?, content: String?): String =
      activity.saveRecoveryKitToDownloadsInternal(fileName, content)

    @Keep
    @JavascriptInterface
    fun shareRecoveryKit(fileName: String?, content: String?): Boolean =
      activity.shareRecoveryKitInternal(fileName, content)

    @Keep
    @JavascriptInterface
    fun fetchAllowedReleaseText(url: String?): String =
      activity.fetchAllowedReleaseTextInternal(url)

    @Keep
    @JavascriptInterface
    fun downloadAndInstallApk(
      assetUrl: String?,
      assetName: String?,
      expectedSha256: String?
    ): String = activity.downloadAndInstallApkInternal(assetUrl, assetName, expectedSha256)

    @Keep
    @JavascriptInterface
    fun installPendingApk(): Boolean = activity.installPendingApkInternal()

    @Keep
    @JavascriptInterface
    fun canInstallPackages(): Boolean = activity.packageManager.canRequestPackageInstalls()

    @Keep
    @JavascriptInterface
    fun getLastOtaStatusJson(): String = activity.lastOtaStatusJson

    @Keep
    @JavascriptInterface
    fun listNativeCaptureTargetsJson(): String = activity.listNativeCaptureTargetsJsonInternal()

    @Keep
    @JavascriptInterface
    fun startNativeScreenAudioCapture(
      width: Int,
      height: Int,
      fps: Int,
      captureAudio: Boolean
    ): String = activity.startNativeScreenAudioCaptureInternal(width, height, fps, captureAudio)

    @Keep
    @JavascriptInterface
    fun pollNativeScreenAudioPacket(lastFrameSeq: Long): String =
      activity.pollNativeScreenAudioPacketInternal(lastFrameSeq)

    @Keep
    @JavascriptInterface
    fun pollNativeScreenAudioOnlyPacket(): String =
      activity.pollNativeScreenAudioOnlyPacketInternal()

    @Keep
    @JavascriptInterface
    fun stopNativeScreenAudioCapture(): Boolean =
      activity.stopNativeScreenAudioCaptureInternal(notifyWebView = true, reason = "user_stopped")

    @Keep
    @JavascriptInterface
    fun getHardwareEcoProfileJson(): String = activity.getHardwareEcoProfileJsonInternal()
  }

  internal fun areNotificationsEnabledInternal(): Boolean {
    if (!NotificationManagerCompat.from(this).areNotificationsEnabled()) {
      return false
    }
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
      return ContextCompat.checkSelfPermission(
        this,
        Manifest.permission.POST_NOTIFICATIONS
      ) == PackageManager.PERMISSION_GRANTED
    }
    return true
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

  private fun extractHandleFromBody(body: String): String {
    val m = Regex("@([a-zA-Z0-9_.-]+)").find(body)
    return m?.groupValues?.getOrNull(1).orEmpty()
  }

  private fun startNativeCallRingtone() {
    synchronized(ringtoneLock) {
      runCatching {
        if (activeRingtone?.isPlaying == true) return
        val uri = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_RINGTONE) ?: return
        val rt = RingtoneManager.getRingtone(applicationContext, uri) ?: return
        rt.audioAttributes = AudioAttributes.Builder()
          .setUsage(AudioAttributes.USAGE_NOTIFICATION_RINGTONE)
          .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
          .build()
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
          rt.isLooping = true
        }
        rt.play()
        activeRingtone = rt
      }.onFailure { err ->
        Log.w(TAG, "Unable to play native call ringtone: $err")
      }
    }
  }

  private fun stopNativeCallRingtone() {
    synchronized(ringtoneLock) {
      val rt = activeRingtone ?: return
      activeRingtone = null
      runCatching {
        if (rt.isPlaying) rt.stop()
      }
    }
  }

  internal fun postAlertNotificationInternal(
    tag: String,
    title: String,
    body: String,
    category: String
  ) {
    ensureAlertNotificationChannels()
    // Guard POST_NOTIFICATIONS BEFORE starting any looping ringtone so denied permissions
    // can never leave an unstoppable ringtone without a notification dismiss UI.
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
      val granted = ContextCompat.checkSelfPermission(
        this,
        Manifest.permission.POST_NOTIFICATIONS
      ) == PackageManager.PERMISSION_GRANTED
      if (!granted) return
    }
    if (!NotificationManagerCompat.from(this).areNotificationsEnabled()) return
    val nm = getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return
    val isCall = category.trim().lowercase(Locale.ROOT) == "call"
    if (isCall) {
      callRinging = true
      if (ringingCallerHandle.isEmpty()) {
        ringingCallerHandle = extractHandleFromBody(body)
      }
      startNativeCallRingtone()
    }
    runCatching {
      val openIntent = Intent(this, MainActivity::class.java).apply {
        flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
      }
      val pendingFlags = PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
      val pending = PendingIntent.getActivity(this, tag.hashCode(), openIntent, pendingFlags)
      val channelId = if (isCall) CHANNEL_CALLS else CHANNEL_MESSAGES
      val builder = NotificationCompat.Builder(this, channelId)
        .setSmallIcon(if (isCall) android.R.drawable.sym_call_incoming else android.R.drawable.stat_notify_chat)
        .setContentTitle(title.take(96))
        .setContentText(body.take(240))
        .setPriority(NotificationCompat.PRIORITY_HIGH)
        .setCategory(
          if (isCall) NotificationCompat.CATEGORY_CALL else NotificationCompat.CATEGORY_MESSAGE
        )
        .setContentIntent(pending)

      if (isCall) {
        val caller = ringingCallerHandle.ifEmpty { extractHandleFromBody(body) }
        val acceptIntent = Intent(this, MainActivity::class.java).apply {
          action = ACTION_CALL_ACCEPT
          putExtra(EXTRA_CALLER_HANDLE, caller)
          flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_NEW_TASK
        }
        val acceptPending = PendingIntent.getActivity(this, REQ_CALL_ACCEPT, acceptIntent, pendingFlags)

        val declineIntent = Intent(ACTION_CALL_DECLINE).apply {
          setPackage(packageName)
          putExtra(EXTRA_CALLER_HANDLE, caller)
        }
        val declinePending = PendingIntent.getBroadcast(this, REQ_CALL_DECLINE, declineIntent, pendingFlags)

        val fullScreenPending = PendingIntent.getActivity(this, REQ_CALL_FULLSCREEN, openIntent, pendingFlags)
        builder
          .setOngoing(true)
          .setAutoCancel(false)
          .setFullScreenIntent(fullScreenPending, true)
          .addAction(android.R.drawable.ic_menu_call, "Accept", acceptPending)
          .addAction(android.R.drawable.ic_menu_close_clear_cancel, "Decline", declinePending)
      } else {
        builder.setAutoCancel(true)
      }

      nm.notify(tag, ALERT_NOTIFICATION_ID, builder.build())
    }.onFailure { err ->
      Log.w(TAG, "Unable to post alert notification '$tag': $err")
      if (isCall) {
        callRinging = false
        stopNativeCallRingtone()
      }
    }
  }

  internal fun cancelAlertNotificationInternal(tag: String) {
    if (tag == "nt98-incoming-call") {
      callRinging = false
      stopNativeCallRingtone()
    }
    val nm = getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return
    runCatching {
      nm.cancel(tag, ALERT_NOTIFICATION_ID)
    }
  }

  companion object {
    private const val TAG = "Nt98MainActivity"
    const val ROUTE_SPEAKER = "speaker"
    const val ROUTE_EARPIECE = "earpiece"
    const val ROUTE_BLUETOOTH = "bluetooth"
    private const val CHANNEL_MESSAGES = "nt98_e2ee_messages"
    private const val CHANNEL_CALLS = "nt98_e2ee_calls"
    private const val ALERT_NOTIFICATION_ID = 9802
    private const val REQ_POST_NOTIFICATIONS = 9810
    private const val REQ_BLUETOOTH_CONNECT = 9811
    private const val REQ_CALL_ACCEPT = 9812
    private const val REQ_CALL_DECLINE = 9813
    private const val REQ_CALL_FULLSCREEN = 9814
    private const val ACTION_CALL_ACCEPT = "io.nt98.console.action.CALL_ACCEPT"
    private const val ACTION_CALL_DECLINE = "io.nt98.console.action.CALL_DECLINE"
    private const val EXTRA_CALLER_HANDLE = "caller_handle"
    private const val VAULT_FILE_NAME = "nt98-identity-vault.v1.json"
    private const val ANDROID_KEYSTORE_PROVIDER = "AndroidKeyStore"
    private const val ANDROID_KEYSTORE_VAULT_ALIAS = "NT98_VAULT_MASTER_KEY_V1"
    private const val AES_GCM_TRANSFORMATION = "AES/GCM/NoPadding"
    private const val VAULT_KEYSTORE_FORMAT = "nt98-android-keystore-gcm-v1"
    private const val MAX_VAULT_BYTES = 16 * 1024 * 1024
    private const val MAX_RELEASE_TEXT_BYTES = 256 * 1024
    private const val MAX_OTA_REDIRECTS = 6
    private const val PENDING_INSTALL_DEBOUNCE_MS = 500L
    private const val CAPTURE_AUDIO_SAMPLE_RATE = 48_000
    private const val CAPTURE_AUDIO_CHANNELS = 2
    // 1,500ms bounded stereo 16-bit PCM ring buffer: 48,000 * 1.500 * 2ch * 2bytes = 288,000 bytes
    private const val CAPTURE_AUDIO_RING_BYTES = (CAPTURE_AUDIO_SAMPLE_RATE * CAPTURE_AUDIO_CHANNELS * 2 * 3) / 2
    // 20ms stereo 16-bit read chunk: 960 stereo frames = 3,840 bytes
    private const val CAPTURE_AUDIO_CHUNK_BYTES = (CAPTURE_AUDIO_SAMPLE_RATE / 50) * CAPTURE_AUDIO_CHANNELS * 2
    private const val CAPTURE_TILE_SIZE = 64
    private const val CAPTURE_TILE_SAMPLE_STRIDE = 8
    private const val FNV_OFFSET_BASIS_64 = -3750763034362895579L // 0xcbf29ce484222325
    private const val FNV_PRIME_64 = 1099511628211L // 0x100000001b3
    private val EMPTY_BYTES = ByteArray(0)
    private const val EXPECTED_RELEASE_CERT_SHA256 =
      "b4c9a60d2e0d2942ffe513bb152b7e9ab76d59eb000cffedf929fbcb12f12d3e"
    private val HEX_CHARS = charArrayOf(
      '0', '1', '2', '3', '4', '5', '6', '7',
      '8', '9', 'a', 'b', 'c', 'd', 'e', 'f'
    )

    private const val DOCUMENT_START_VAULT_BOOTSTRAP_JS = """
      (function() {
        try {
          if (typeof window === 'undefined' || !window.__NT98_ANDROID__) return;
          if (!window.__NT98_NATIVE_APK_INSTALL_LISTENER__) {
            window.__NT98_NATIVE_APK_INSTALL_LISTENER__ = true;
            window.__NT98_APK_INSTALL_LISTENER_WIRED__ = true;
            window.addEventListener('nt98:apk-install-request', function() {
              try { window.__NT98_ANDROID__.installPendingApk(); } catch (_) {}
            });
          }
          // Never expose plaintext vault or secretSeedHex on window; identityVault.ts hydrates
          // secrets strictly in-memory via __NT98_ANDROID__.readIdentityVaultJson().
          try { delete window.__NT98_ANDROID_VAULT_SEED_JSON__; } catch (_) {}
          var search = window.location && window.location.search ? window.location.search : '';
          if (search.indexOf('handle=') !== -1 || search.indexOf('secret=') !== -1) return;
          if (typeof localStorage === 'undefined') return;
          var rawVault = window.__NT98_ANDROID__.readIdentityVaultJson();
          if (!rawVault || rawVault.length < 2) return;
          var parsed = JSON.parse(rawVault);
          var entries = parsed && typeof parsed.entries === 'object' ? parsed.entries : null;
          if (!entries) return;
          var vaultSavedAt = Number(parsed.savedAtMs || entries['nt98.vault_saved_at_ms'] || '0') || 0;
          var localSavedAt = Number(localStorage.getItem('nt98.vault_saved_at_ms') || '0') || 0;
          var hasLocalProfile = Boolean(localStorage.getItem('nt98.profile.v3'));
          var shouldRestore = !hasLocalProfile || (vaultSavedAt > 0 && vaultSavedAt > localSavedAt);
          if (!shouldRestore) return;
          var restoredCount = 0;
          for (var key in entries) {
            if (!Object.prototype.hasOwnProperty.call(entries, key)) continue;
            if (key.indexOf('nt98.') !== 0 || typeof entries[key] !== 'string') continue;
            if (key === 'nt98.vault_saved_at_ms' || key === 'nt98.friend_secret.v5' || key === 'nt98.handle') continue;
            if (key === 'nt98.profile.v3' || key === 'nt98.profile') {
              try {
                var prof = JSON.parse(entries[key]);
                if (prof && typeof prof === 'object' && !Array.isArray(prof)) {
                  delete prof.secretSeedHex;
                  prof.secretSeedRedacted = true;
                  localStorage.setItem(key, JSON.stringify(prof));
                  restoredCount++;
                }
              } catch (_) {}
            } else {
              try {
                localStorage.setItem(key, entries[key]);
                restoredCount++;
              } catch (_) {}
            }
          }
          if (restoredCount > 0) {
            if (vaultSavedAt > 0) {
              try { localStorage.setItem('nt98.vault_saved_at_ms', String(vaultSavedAt)); } catch (_) {}
            }
            window.__NT98_VAULT_RESTORED_AT_BOOT__ = restoredCount;
          }
        } catch (_) {}
      })();
    """
  }
}
