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
import androidx.core.content.ContextCompat

/**
 * Keeps NT98 voice (WebRTC + E2EE audio transport) alive while backgrounded or screen-off.
 *
 * On Android 14/15 (`targetSdk = 35`), strictly verifies `RECORD_AUDIO` permission and passes
 * ONLY `ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE` (never `CONNECTED_DEVICE` or
 * `MEDIA_PROJECTION` without active OS tokens, which throws `SecurityException` on API 34+).
 * Holds both a partial CPU `WakeLock` and a low-latency `WifiManager.WifiLock` until `onDestroy()`.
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
        if (intent?.action == ACTION_USER_DISCONNECT) {
            Log.i(TAG, "User tapped Disconnect in voice notification shade; notifying MainActivity & WebView")
            runCatching { onUserDisconnectRequested?.invoke() }
            runCatching {
                sendBroadcast(Intent(ACTION_USER_DISCONNECT).setPackage(packageName))
            }
            stopSelfCleanly()
            return START_NOT_STICKY
        }

        if (intent?.action == ACTION_STOP) {
            stopSelfCleanly()
            return START_NOT_STICKY
        }

        val callTitle = intent?.getStringExtra(EXTRA_CALL_TITLE)
            ?.takeIf { it.isNotBlank() }
            ?: "NT98 voice connected"

        val hasMicPermission = ContextCompat.checkSelfPermission(
            this,
            Manifest.permission.RECORD_AUDIO
        ) == PackageManager.PERMISSION_GRANTED

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE && !hasMicPermission) {
            Log.w(TAG, "Skipping microphone foreground service on API 34+: RECORD_AUDIO not granted")
            stopSelf()
            return START_NOT_STICKY
        }

        val started = runCatching {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
                startForeground(
                    NOTIFICATION_ID,
                    buildNotification(callTitle),
                    ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE
                )
            } else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R && hasMicPermission) {
                startForeground(
                    NOTIFICATION_ID,
                    buildNotification(callTitle),
                    ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE
                )
            } else {
                startForeground(NOTIFICATION_ID, buildNotification(callTitle))
            }
        }.onFailure { err ->
            Log.e(TAG, "Failed to enter foreground call mode: $err")
        }.isSuccess

        if (!started) {
            isActive = false
            stopSelf()
            return START_NOT_STICKY
        }

        isActive = true
        acquireLocks()

        val pm = getSystemService(Context.POWER_SERVICE) as PowerManager
        val screenOff = !pm.isInteractive
        val pssMb = currentPssMb()
        runCatching { nativeOnServiceStarted(screenOff, pssMb) }
            .onFailure { Log.w(TAG, "native status bridge unavailable: $it") }
        if (pssMb > PSS_BUDGET_MB) {
            Log.w(TAG, "PSS $pssMb MB exceeds $PSS_BUDGET_MB MB budget")
        }
        return START_STICKY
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
        // Voice survives swipe-away of the UI; only an explicit ACTION_STOP / ACTION_USER_DISCONNECT ends it.
        Log.i(TAG, "Task removed from Recents; keeping active voice foreground service alive=${isActive}")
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

    private fun buildNotification(title: String): Notification {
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
        return NotificationCompat.Builder(this, CHANNEL_ID)
            .setContentTitle(title)
            .setContentText("End-to-end encrypted")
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
        const val EXTRA_CALL_TITLE = "call_title"
        private const val CHANNEL_ID = "nt98_voice"
        private const val NOTIFICATION_ID = 9801
        // Shared process with Trichrome WebView (~115-135 MB baseline RSS/PSS); budget covers process-wide PSS.
        private const val PSS_BUDGET_MB = 180f

        @Volatile
        var isActive: Boolean = false

        @Volatile
        var onUserDisconnectRequested: (() -> Unit)? = null

        init {
            runCatching { System.loadLibrary("nt98_console_lib") }
        }

        fun start(
            context: Context,
            title: String = "NT98 voice connected",
            screenShare: Boolean = false
        ) {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
                val granted = ContextCompat.checkSelfPermission(
                    context,
                    Manifest.permission.RECORD_AUDIO
                ) == PackageManager.PERMISSION_GRANTED
                if (!granted) {
                    Log.w(TAG, "RECORD_AUDIO not granted yet; deferring Nt98VoiceForegroundService start")
                    return
                }
            }
            val intent = Intent(context, Nt98VoiceForegroundService::class.java)
                .putExtra(EXTRA_CALL_TITLE, title)
                .putExtra(EXTRA_SCREEN_SHARE, screenShare)
            runCatching { context.startForegroundService(intent) }
                .onFailure { Log.w(TAG, "Unable to start Nt98VoiceForegroundService: $it") }
        }

        fun stop(context: Context) {
            runCatching {
                context.stopService(Intent(context, Nt98VoiceForegroundService::class.java))
            }.onFailure { Log.w(TAG, "Unable to stop Nt98VoiceForegroundService: $it") }
        }
    }
}
