package dev.nt98.console

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.net.wifi.WifiManager
import android.os.Build
import android.os.Debug
import android.os.IBinder
import android.os.PowerManager
import android.util.Log
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat

/**
 * Keeps NT98 voice (WebRTC + E2EE audio transport) and optional MediaProjection screen/audio
 * capture alive while backgrounded or screen-off.
 *
 * On Android 14/15/16 (`targetSdk = 35`), uses `ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE`
 * when `RECORD_AUDIO` is granted and falls back to `ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK`
 * for listen-only or pre-mic-grant calls. NEVER includes `FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION`
 * unless `EXTRA_HAS_MEDIA_PROJECTION` is explicitly `true` (passed strictly AFTER the user grants
 * `MediaProjection` consent with `Activity.RESULT_OK`). Stops cleanly on `onTaskRemoved` and
 * returns `START_NOT_STICKY` so WakeLock and WifiLock are never orphaned after swipe-away.
 */
class Nt98VoiceForegroundService : Service() {

    private var wakeLock: PowerManager.WakeLock? = null
    private var wifiLock: WifiManager.WifiLock? = null

    // JNI entry points implemented in the Rust core (android-only).
    private external fun nativeOnServiceStarted(screenOff: Boolean, pssMb: Float)
    private external fun nativeOnServiceStopped()

    override fun onCreate() {
        super.onCreate()
        ensureChannel()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent == null) {
            stopSelfCleanly()
            return START_NOT_STICKY
        }

        if (intent.action == ACTION_USER_DISCONNECT) {
            Log.i(TAG, "User tapped Disconnect in voice notification shade; notifying MainActivity & WebView")
            runCatching { onUserDisconnectRequested?.invoke() }
            runCatching {
                sendBroadcast(Intent(ACTION_USER_DISCONNECT).setPackage(packageName))
            }
            stopSelfCleanly()
            return START_NOT_STICKY
        }

        if (intent.action == ACTION_STOP) {
            stopSelfCleanly()
            return START_NOT_STICKY
        }

        val callTitle = intent.getStringExtra(EXTRA_CALL_TITLE)
            ?.takeIf { it.isNotBlank() }
            ?: "NT98 voice connected"

        // CRITICAL Android 14/15/16 safety: NEVER include FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION
        // unless MainActivity explicitly received RESULT_OK from MediaProjectionManager consent.
        val hasMediaProjection = intent.getBooleanExtra(EXTRA_HAS_MEDIA_PROJECTION, false)

        val hasMicPermission = ContextCompat.checkSelfPermission(
            this,
            Manifest.permission.RECORD_AUDIO
        ) == PackageManager.PERMISSION_GRANTED

        val baseFgsType = if (hasMicPermission) {
            ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE
        } else {
            ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK
        }

        val requestedFgsType = if (hasMediaProjection && Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            baseFgsType or ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION
        } else {
            baseFgsType
        }

        val notification = buildNotification(callTitle, hasMediaProjection)
        var effectiveMicType = hasMicPermission
        var effectiveMediaProjectionType = false

        var started = runCatching {
            ServiceCompat.startForeground(
                this,
                NOTIFICATION_ID,
                notification,
                requestedFgsType
            )
            effectiveMediaProjectionType = hasMediaProjection
        }.onFailure { err ->
            Log.e(
                TAG,
                "Failed to enter foreground mode (hasMic=$hasMicPermission, hasMediaProjection=$hasMediaProjection): $err"
            )
        }.isSuccess

        // Fallback if combining MICROPHONE + MEDIA_PROJECTION is rejected on an OEM ROM while
        // user explicitly granted MediaProjection consent: retry with MEDIA_PROJECTION alone.
        if (!started && hasMediaProjection && Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            started = runCatching {
                ServiceCompat.startForeground(
                    this,
                    NOTIFICATION_ID,
                    notification,
                    ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION
                )
                effectiveMicType = false
                effectiveMediaProjectionType = true
            }.onFailure { err ->
                Log.e(TAG, "Fallback MEDIA_PROJECTION-only startForeground failed: $err")
            }.isSuccess
        }

        if (!started) {
            isActive = false
            isUsingMicrophoneType = false
            isUsingMediaProjectionType = false
            notifyMediaProjectionReady(false)
            stopSelf()
            return START_NOT_STICKY
        }

        isActive = true
        isUsingMicrophoneType = effectiveMicType
        isUsingMediaProjectionType = effectiveMediaProjectionType
        if (hasMediaProjection) {
            notifyMediaProjectionReady(effectiveMediaProjectionType)
        }
        acquireLocks()

        val pm = getSystemService(Context.POWER_SERVICE) as PowerManager
        val screenOff = !pm.isInteractive
        val pssMb = currentPssMb()
        runCatching { nativeOnServiceStarted(screenOff, pssMb) }
            .onFailure { Log.w(TAG, "native status bridge unavailable: $it") }
        if (pssMb > PSS_BUDGET_MB) {
            Log.w(TAG, "PSS $pssMb MB exceeds $PSS_BUDGET_MB MB budget")
        }
        return START_NOT_STICKY
    }

    override fun onTimeout(startId: Int) {
        Log.w(TAG, "Foreground service timeout (API 34) on startId=$startId; stopping cleanly")
        stopSelfCleanly()
    }

    override fun onTimeout(startId: Int, fgsType: Int) {
        Log.w(TAG, "Foreground service timeout (API 35) on startId=$startId fgsType=$fgsType; stopping cleanly")
        stopSelfCleanly()
    }

    override fun onTaskRemoved(rootIntent: Intent?) {
        // WebRTC/WebAudio run inside MainActivity's WebView; swiping the task away destroys the
        // WebView, so stop the FGS cleanly to avoid leaking WakeLock/WifiLock and an orphaned shade.
        Log.i(TAG, "Task removed from Recents; stopping voice foreground service cleanly")
        stopSelfCleanly()
        super.onTaskRemoved(rootIntent)
    }

    override fun onDestroy() {
        stopSelfCleanly(callStopSelf = false)
        super.onDestroy()
    }

    override fun onBind(intent: Intent?): IBinder? = null

    private fun acquireLocks() {
        // Partial CPU wake lock keeps the audio/RTP processing threads active with screen off.
        if (wakeLock?.isHeld != true) {
            val pm = getSystemService(Context.POWER_SERVICE) as? PowerManager
            wakeLock = pm?.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "nt98:voice")?.apply {
                setReferenceCounted(false)
                runCatching { acquire() }
            }
        }
        // Low-latency Wi-Fi lock prevents WLAN power-save packet batching during active VoIP calls.
        if (wifiLock?.isHeld != true) {
            val wm = applicationContext.getSystemService(Context.WIFI_SERVICE) as? WifiManager
            val wifiMode = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                WifiManager.WIFI_MODE_FULL_LOW_LATENCY
            } else {
                @Suppress("DEPRECATION")
                WifiManager.WIFI_MODE_FULL_HIGH_PERF
            }
            wifiLock = wm?.createWifiLock(wifiMode, "nt98:voice_wifi")?.apply {
                setReferenceCounted(false)
                runCatching { acquire() }
            }
        }
    }

    private fun releaseLocks() {
        wakeLock?.let { lock ->
            runCatching { if (lock.isHeld) lock.release() }
        }
        wakeLock = null

        wifiLock?.let { lock ->
            runCatching { if (lock.isHeld) lock.release() }
        }
        wifiLock = null
    }

    private fun stopSelfCleanly(callStopSelf: Boolean = true) {
        isActive = false
        isUsingMicrophoneType = false
        isUsingMediaProjectionType = false
        notifyMediaProjectionReady(false)
        runCatching { nativeOnServiceStopped() }
        releaseLocks()
        runCatching { stopForeground(STOP_FOREGROUND_REMOVE) }
        if (callStopSelf) stopSelf()
    }

    private fun currentPssMb(): Float {
        val info = Debug.MemoryInfo()
        Debug.getMemoryInfo(info)
        return info.totalPss / 1024f
    }

    private fun ensureChannel() {
        val nm = getSystemService(NotificationManager::class.java)
        if (nm.getNotificationChannel(CHANNEL_ID) == null) {
            nm.createNotificationChannel(
                NotificationChannel(CHANNEL_ID, "NT98 voice", NotificationManager.IMPORTANCE_LOW)
            )
        }
    }

    private fun buildNotification(title: String, hasMediaProjection: Boolean = false): Notification {
        val open = (packageManager.getLaunchIntentForPackage(packageName)
            ?: Intent().setClassName(this, "io.nt98.console.MainActivity")).apply {
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
        }
        val pi = PendingIntent.getActivity(
            this,
            0,
            open,
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
        )
        val stop = PendingIntent.getService(
            this,
            1,
            Intent(this, Nt98VoiceForegroundService::class.java).setAction(ACTION_USER_DISCONNECT),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
        )
        val contentText = if (hasMediaProjection) {
            "End-to-end encrypted · Sharing screen & app audio"
        } else {
            "End-to-end encrypted"
        }
        return NotificationCompat.Builder(this, CHANNEL_ID)
            .setContentTitle(title)
            .setContentText(contentText)
            .setSmallIcon(android.R.drawable.ic_btn_speak_now)
            .setOngoing(true)
            .setCategory(Notification.CATEGORY_CALL)
            .setContentIntent(pi)
            .addAction(0, "Disconnect", stop)
            .build()
    }

    companion object {
        private const val TAG = "Nt98VoiceFgs"
        const val ACTION_STOP = "dev.nt98.console.action.STOP_VOICE"
        const val ACTION_USER_DISCONNECT = "dev.nt98.console.action.USER_DISCONNECT_VOICE"
        const val EXTRA_SCREEN_SHARE = "screen_share"
        const val EXTRA_HAS_MEDIA_PROJECTION = "has_media_projection"
        const val EXTRA_CALL_TITLE = "call_title"
        private const val CHANNEL_ID = "nt98_voice"
        private const val NOTIFICATION_ID = 9801
        // Shared process with Trichrome WebView (~115-135 MB baseline RSS/PSS); budget covers process-wide PSS.
        private const val PSS_BUDGET_MB = 180f

        @Volatile
        var isActive: Boolean = false

        @Volatile
        var isUsingMicrophoneType: Boolean = false

        @Volatile
        var isUsingMediaProjectionType: Boolean = false

        @Volatile
        var onUserDisconnectRequested: (() -> Unit)? = null

        private val mediaProjectionReadyLock = Any()
        private var pendingMediaProjectionReadyCallback: ((Boolean) -> Unit)? = null

        private fun notifyMediaProjectionReady(ready: Boolean) {
            val cb = synchronized(mediaProjectionReadyLock) {
                val c = pendingMediaProjectionReadyCallback
                pendingMediaProjectionReadyCallback = null
                c
            }
            if (cb != null) {
                runCatching { cb.invoke(ready) }
                    .onFailure { Log.w(TAG, "onMediaProjectionForegroundReady callback failed: $it") }
            }
        }

        init {
            runCatching { System.loadLibrary("nt98_console_lib") }
        }

        fun start(
            context: Context,
            title: String = "NT98 voice connected",
            screenShare: Boolean = false,
            hasMediaProjection: Boolean = false
        ): Boolean {
            val intent = Intent(context, Nt98VoiceForegroundService::class.java)
                .putExtra(EXTRA_CALL_TITLE, title)
                .putExtra(EXTRA_SCREEN_SHARE, screenShare || hasMediaProjection)
                .putExtra(EXTRA_HAS_MEDIA_PROJECTION, hasMediaProjection)
            return runCatching {
                context.startForegroundService(intent)
                true
            }.onFailure { err ->
                Log.w(TAG, "Unable to start Nt98VoiceForegroundService: $err")
            }.getOrDefault(false)
        }

        /**
         * Starts/upgrades the foreground service with `FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION`
         * strictly AFTER the user has granted `MediaProjection` consent (`Activity.RESULT_OK`),
         * invoking `onReady(true)` only once `ServiceCompat.startForeground` has completed so
         * `MediaProjectionManager.getMediaProjection()` never races on Android 14/15/16.
         */
        fun startForMediaProjection(
            context: Context,
            title: String = "NT98 screen & audio share",
            onReady: (Boolean) -> Unit
        ): Boolean {
            synchronized(mediaProjectionReadyLock) {
                pendingMediaProjectionReadyCallback = onReady
            }
            val dispatched = start(
                context = context,
                title = title,
                screenShare = true,
                hasMediaProjection = true
            )
            if (!dispatched) {
                notifyMediaProjectionReady(false)
            }
            return dispatched
        }

        fun stop(context: Context) {
            notifyMediaProjectionReady(false)
            runCatching {
                context.stopService(Intent(context, Nt98VoiceForegroundService::class.java))
            }.onFailure { Log.w(TAG, "Unable to stop Nt98VoiceForegroundService: $it") }
        }
    }
}
