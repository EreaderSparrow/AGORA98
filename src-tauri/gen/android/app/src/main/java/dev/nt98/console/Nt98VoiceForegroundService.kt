package dev.nt98.console

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Debug
import android.os.IBinder
import android.os.PowerManager
import android.util.Log
import androidx.core.app.NotificationCompat

/**
 * Keeps NT98 voice (str0m sans-I/O WebRTC + Oboe low-latency audio, SFrame E2EE) alive with
 * the screen off. The WebView is NOT required: the Rust core (nt98_console_lib) runs the
 * transport/audio loop; this service only pins the process at foreground priority.
 *
 * Budget: < 28 MB PSS with screen off (Rust core ~18.4 MB, WebView released).
 */
class Nt98VoiceForegroundService : Service() {

    private var wakeLock: PowerManager.WakeLock? = null

    // JNI entry points implemented in the Rust core (android-only).
    private external fun nativeOnServiceStarted(screenOff: Boolean, pssMb: Float)
    private external fun nativeOnServiceStopped()

    override fun onCreate() {
        super.onCreate()
        ensureChannel()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == ACTION_STOP) {
            stopSelfCleanly()
            return START_NOT_STICKY
        }
        val withProjection = intent?.getBooleanExtra(EXTRA_SCREEN_SHARE, false) == true
        // API 34+ requires the types at runtime; they must be a subset of the manifest types.
        var type = ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE or
            ServiceInfo.FOREGROUND_SERVICE_TYPE_CONNECTED_DEVICE
        if (withProjection) type = type or ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION
        startForeground(NOTIFICATION_ID, buildNotification(), type)

        // Partial wake lock keeps CPU for the audio thread; released in onDestroy.
        if (wakeLock == null) {
            val pm = getSystemService(Context.POWER_SERVICE) as PowerManager
            wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "nt98:voice").apply {
                setReferenceCounted(false)
                acquire()
            }
        }

        val screenOff = !(getSystemService(Context.POWER_SERVICE) as PowerManager).isInteractive
        runCatching { nativeOnServiceStarted(screenOff, currentPssMb()) }
            .onFailure { Log.w(TAG, "native status bridge unavailable: $it") }
        if (currentPssMb() > PSS_BUDGET_MB) {
            Log.w(TAG, "PSS ${currentPssMb()} MB exceeds ${PSS_BUDGET_MB} MB budget")
        }
        return START_STICKY
    }

    override fun onTaskRemoved(rootIntent: Intent?) {
        // Voice survives swipe-away of the UI; only an explicit ACTION_STOP ends it.
        super.onTaskRemoved(rootIntent)
    }

    override fun onDestroy() {
        stopSelfCleanly(callStopSelf = false)
        super.onDestroy()
    }

    override fun onBind(intent: Intent?): IBinder? = null

    private fun stopSelfCleanly(callStopSelf: Boolean = true) {
        runCatching { nativeOnServiceStopped() }
        wakeLock?.let { if (it.isHeld) it.release() }
        wakeLock = null
        stopForeground(STOP_FOREGROUND_REMOVE)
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

    private fun buildNotification(): Notification {
        val open = packageManager.getLaunchIntentForPackage(packageName)
        val pi = PendingIntent.getActivity(
            this, 0, open, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
        )
        val stop = PendingIntent.getService(
            this, 1,
            Intent(this, Nt98VoiceForegroundService::class.java).setAction(ACTION_STOP),
            PendingIntent.FLAG_IMMUTABLE
        )
        return NotificationCompat.Builder(this, CHANNEL_ID)
            .setContentTitle("NT98 voice connected")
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
        const val EXTRA_SCREEN_SHARE = "screen_share"
        private const val CHANNEL_ID = "nt98_voice"
        private const val NOTIFICATION_ID = 9801
        private const val PSS_BUDGET_MB = 28f

        init {
            runCatching { System.loadLibrary("nt98_console_lib") }
        }

        fun start(context: Context, screenShare: Boolean = false) {
            val i = Intent(context, Nt98VoiceForegroundService::class.java)
                .putExtra(EXTRA_SCREEN_SHARE, screenShare)
            context.startForegroundService(i)
        }
    }
}
