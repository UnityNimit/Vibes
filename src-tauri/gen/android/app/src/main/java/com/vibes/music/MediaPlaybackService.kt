package com.vibes.music

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.ServiceInfo
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Canvas
import android.graphics.Paint
import android.graphics.PorterDuff
import android.graphics.PorterDuffXfermode
import android.graphics.Rect
import android.graphics.RectF
import android.graphics.drawable.Icon
import android.media.AudioAttributes
import android.media.AudioManager
import android.media.MediaMetadata
import android.media.RingtoneManager
import android.media.session.MediaSession
import android.media.session.PlaybackState
import android.net.wifi.WifiManager
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import android.os.SystemClock
import android.widget.RemoteViews
import androidx.core.content.ContextCompat
import java.io.InputStream
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors

class MediaPlaybackService : Service() {

    private lateinit var mediaSession: MediaSession
    private val mainHandler = Handler(Looper.getMainLooper())
    private val imageExecutor = Executors.newSingleThreadExecutor()
    private val stateExecutor = Executors.newSingleThreadExecutor()

    private var currentTitle: String = "Vibes"
    private var currentArtist: String = ""
    private var currentArtworkUrl: String = ""
    private var currentDurationSec: Double = 0.0
    private var currentPositionSec: Double = 0.0
    private var isPlaying: Boolean = false
    private var isTrackLoading: Boolean = false
    private var currentArtworkBitmap: Bitmap? = null
    private var currentNotificationBitmap: Bitmap? = null
    @Volatile
    private var currentArtworkTargetUrl: String = ""
    @Volatile
    private var isForegroundStarted: Boolean = false
    @Volatile
    private var isServiceStopped: Boolean = false
    private val stateLock = Any()
    private var lastNotifKey: String? = null
    private var noisyReceiverRegistered: Boolean = false

    private val becomingNoisyReceiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context?, intent: Intent?) {
            if (intent?.action == AudioManager.ACTION_AUDIO_BECOMING_NOISY && (isPlaying || isPlayingNow)) {
                MainActivity.sendMediaCommand("pause")
            }
        }
    }

    private val idleDetachRunnable = Runnable {
        if (!isPlaying && !isTrackLoading && !isServiceStopped) {
            releaseLocks()
            stopForegroundDetachSync()
        }
    }

    private val keepaliveRunnable = object : Runnable {
        override fun run() {
            if (isServiceStopped) return
            if (isPlaying || isTrackLoading || isPlayingNow) {
                acquireLocks()
                mainHandler.postDelayed(this, LOCK_RENEW_INTERVAL_MS)
            }
        }
    }

    private fun buildNotifKeyLocked(): String {
        val hasBmp = (currentNotificationBitmap ?: currentArtworkBitmap) != null
        return "$isPlaying|$currentTitle|$currentArtist|$currentArtworkTargetUrl|$hasBmp"
    }

    private var cachedContentIntent: PendingIntent? = null
    private var cachedPrevAction: Notification.Action? = null
    private var cachedNextAction: Notification.Action? = null
    private var cachedPlayAction: Notification.Action? = null
    private var cachedPauseAction: Notification.Action? = null
    private var cachedDeleteIntent: PendingIntent? = null
    private var cachedNotificationManager: NotificationManager? = null

    private var wakeLock: PowerManager.WakeLock? = null
    private var wifiLock: WifiManager.WifiLock? = null

    companion object {
        const val CHANNEL_ID = "vibes_media_playback"
        const val JAM_CHANNEL_ID = "vibes_jam_requests"
        const val NOTIFICATION_ID = 1001
        private const val JAM_NOTIF_BASE_ID = 2200
        private const val IDLE_PAUSE_DETACH_MS = 10 * 60 * 1000L
        private const val LOCK_RENEW_INTERVAL_MS = 15 * 60 * 1000L

        const val ACTION_PLAY = "com.vibes.music.ACTION_PLAY"
        const val ACTION_PAUSE = "com.vibes.music.ACTION_PAUSE"
        const val ACTION_TOGGLE = "com.vibes.music.ACTION_TOGGLE"
        const val ACTION_NEXT = "com.vibes.music.ACTION_NEXT"
        const val ACTION_PREVIOUS = "com.vibes.music.ACTION_PREVIOUS"
        const val ACTION_SEEK = "com.vibes.music.ACTION_SEEK"
        const val ACTION_STOP = "com.vibes.music.ACTION_STOP"

        const val ACTION_UPDATE_METADATA = "com.vibes.music.ACTION_UPDATE_METADATA"
        const val ACTION_UPDATE_STATE = "com.vibes.music.ACTION_UPDATE_STATE"
        const val ACTION_SET_LOADING = "com.vibes.music.ACTION_SET_LOADING"

        const val EXTRA_TITLE = "extra_title"
        const val EXTRA_ARTIST = "extra_artist"
        const val EXTRA_ARTWORK_URL = "extra_artwork_url"
        const val EXTRA_DURATION = "extra_duration"
        const val EXTRA_IS_PLAYING = "extra_is_playing"
        const val EXTRA_IS_LOADING = "extra_is_loading"
        const val EXTRA_POSITION = "extra_position"
        const val EXTRA_REQUIRE_FOREGROUND = "extra_require_foreground"

        const val EXTRA_JAM_ACTION = "extra_jam_action"
        const val EXTRA_JAM_REQUEST_ID = "extra_jam_request_id"
        const val EXTRA_JAM_NOTIF_ID = "extra_jam_notif_id"

        @Volatile
        var isPlayingNow: Boolean = false

        @Volatile
        var isForegroundSessionActive: Boolean = false

        @Volatile
        var isServiceRunningInForeground: Boolean = false

        private val jamNotifExecutor = Executors.newSingleThreadExecutor()
        private val activeJamNotifIds = ConcurrentHashMap<String, Int>()

        fun jamNotificationIdFor(requestId: String): Int {
            return JAM_NOTIF_BASE_ID + ((requestId.hashCode() and 0x7fffffff) % 400)
        }

        fun untrackJamNotificationId(requestId: String) {
            activeJamNotifIds.remove(requestId)
        }

        private fun dispatchServiceIntent(context: Context, intent: Intent, fgNeeded: Boolean) {
            try {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && (fgNeeded || !isServiceRunningInForeground)) {
                    if (!isServiceRunningInForeground) {
                        intent.putExtra(EXTRA_REQUIRE_FOREGROUND, true)
                        ContextCompat.startForegroundService(context, intent)
                    } else {
                        try {
                            intent.putExtra(EXTRA_REQUIRE_FOREGROUND, false)
                            context.startService(intent)
                        } catch (_: IllegalStateException) {
                            intent.putExtra(EXTRA_REQUIRE_FOREGROUND, true)
                            ContextCompat.startForegroundService(context, intent)
                        }
                    }
                } else {
                    intent.putExtra(EXTRA_REQUIRE_FOREGROUND, false)
                    context.startService(intent)
                }
            } catch (t: Throwable) {
                android.util.Log.w("MediaPlaybackService", "dispatchServiceIntent error", t)
            }
        }

        fun setTrackLoading(context: Context, loading: Boolean) {
            val intent = Intent(context, MediaPlaybackService::class.java).apply {
                action = ACTION_SET_LOADING
                putExtra(EXTRA_IS_LOADING, loading)
            }
            dispatchServiceIntent(context, intent, loading || isPlayingNow || isForegroundSessionActive)
        }

        fun ensureJamChannel(context: Context, nm: NotificationManager) {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                val existing = nm.getNotificationChannel(JAM_CHANNEL_ID)
                if (existing != null) return
                val soundUri = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_NOTIFICATION)
                val audioAttrs = AudioAttributes.Builder()
                    .setUsage(AudioAttributes.USAGE_NOTIFICATION)
                    .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                    .build()
                val channel = NotificationChannel(
                    JAM_CHANNEL_ID,
                    "Jam Join Requests",
                    NotificationManager.IMPORTANCE_HIGH
                ).apply {
                    description = "Custom alerts when a friend requests to join your Jam"
                    enableVibration(true)
                    vibrationPattern = longArrayOf(0L, 90L, 60L, 120L)
                    setSound(soundUri, audioAttrs)
                    lockscreenVisibility = Notification.VISIBILITY_PUBLIC
                }
                nm.createNotificationChannel(channel)
            }
        }

        fun showJamRequestNotification(
            context: Context,
            requestId: String,
            fromName: String,
            fromPictureUrl: String,
            songTitle: String,
            isInvite: Boolean = false
        ) {
            if (requestId.isBlank()) return
            val appCtx = context.applicationContext
            val notifId = jamNotificationIdFor(requestId)
            activeJamNotifIds[requestId] = notifId

            jamNotifExecutor.execute {
                val nm = appCtx.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
                    ?: return@execute
                ensureJamChannel(appCtx, nm)

                val displayName = fromName.trim().ifEmpty { "Friend" }
                val cleanSong = songTitle.trim()

                val firstNotif = buildJamNotification(
                    appCtx,
                    notifId,
                    requestId,
                    displayName,
                    cleanSong,
                    avatar = null,
                    onlyAlertOnce = false,
                    isInvite = isInvite
                )
                try {
                    nm.notify(notifId, firstNotif)
                } catch (e: SecurityException) {
                    android.util.Log.w("MediaPlaybackService", "POST_NOTIFICATIONS missing for Jam alert", e)
                    return@execute
                } catch (_: Exception) {}

                if (fromPictureUrl.isNotBlank() && activeJamNotifIds.containsKey(requestId)) {
                    val bmp = downloadAndCircleCropAvatar(fromPictureUrl)
                    if (bmp != null && activeJamNotifIds.containsKey(requestId)) {
                        val updatedNotif = buildJamNotification(
                            appCtx,
                            notifId,
                            requestId,
                            displayName,
                            cleanSong,
                            avatar = bmp,
                            onlyAlertOnce = true,
                            isInvite = isInvite
                        )
                        try {
                            nm.notify(notifId, updatedNotif)
                        } catch (_: Exception) {}
                    }
                }
            }
        }

        fun dismissJamRequestNotification(context: Context, requestId: String?) {
            val nm = context.applicationContext.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
                ?: return
            if (requestId.isNullOrBlank()) {
                for ((reqId, nId) in activeJamNotifIds.entries) {
                    activeJamNotifIds.remove(reqId)
                    try {
                        nm.cancel(nId)
                    } catch (_: Exception) {}
                }
                return
            }
            val nId = activeJamNotifIds.remove(requestId) ?: jamNotificationIdFor(requestId)
            try {
                nm.cancel(nId)
            } catch (_: Exception) {}
        }

        private fun buildJamNotification(
            context: Context,
            notifId: Int,
            requestId: String,
            fromName: String,
            songTitle: String,
            avatar: Bitmap?,
            onlyAlertOnce: Boolean,
            isInvite: Boolean = false
        ): Notification {
            val pkg = context.packageName
            val subtitleCompact = if (isInvite) {
                if (songTitle.isNotEmpty()) "Invited you • $songTitle" else "Invited you to jam"
            } else if (songTitle.isNotEmpty()) {
                "Listening to $songTitle"
            } else {
                "Tap to accept or decline"
            }
            val subtitleExpanded = if (isInvite) {
                if (songTitle.isNotEmpty()) "Invited you to jam • ♪ $songTitle" else "Invited you to listen together"
            } else if (songTitle.isNotEmpty()) {
                "Wants to join • ♪ $songTitle"
            } else {
                "Wants to listen together in your Jam"
            }

            val openIntent = Intent(context, MainActivity::class.java).apply {
                flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_NEW_TASK
                putExtra(EXTRA_JAM_ACTION, "open")
                putExtra(EXTRA_JAM_REQUEST_ID, requestId)
                putExtra(EXTRA_JAM_NOTIF_ID, notifId)
            }
            val openPending = PendingIntent.getActivity(
                context,
                notifId * 10 + 1,
                openIntent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
            )

            val acceptIntent = Intent(context, MainActivity::class.java).apply {
                flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_NEW_TASK
                putExtra(EXTRA_JAM_ACTION, "accept")
                putExtra(EXTRA_JAM_REQUEST_ID, requestId)
                putExtra(EXTRA_JAM_NOTIF_ID, notifId)
            }
            val acceptPending = PendingIntent.getActivity(
                context,
                notifId * 10 + 2,
                acceptIntent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
            )

            val declineIntent = Intent(context, JamActionReceiver::class.java).apply {
                putExtra(EXTRA_JAM_ACTION, "decline")
                putExtra(EXTRA_JAM_REQUEST_ID, requestId)
                putExtra(EXTRA_JAM_NOTIF_ID, notifId)
            }
            val declinePending = PendingIntent.getBroadcast(
                context,
                notifId * 10 + 3,
                declineIntent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
            )

            val compactView = RemoteViews(pkg, R.layout.notification_jam_request_compact).apply {
                setTextViewText(R.id.jam_notif_title, if (isInvite) "$fromName invited you" else "$fromName wants to jam")
                setTextViewText(R.id.jam_notif_subtitle, subtitleCompact)
                setTextViewText(R.id.jam_notif_accept_compact, if (isInvite) "Join" else "Accept")
                setOnClickPendingIntent(R.id.jam_notif_accept_compact, acceptPending)
                if (avatar != null) {
                    setImageViewBitmap(R.id.jam_notif_avatar, avatar)
                } else {
                    setImageViewResource(R.id.jam_notif_avatar, R.drawable.ic_notification_small)
                }
            }

            val expandedView = RemoteViews(pkg, R.layout.notification_jam_request_expanded).apply {
                setTextViewText(R.id.jam_notif_badge, if (isInvite) "VIBES JAM INVITE" else "JOIN REQUEST")
                setTextViewText(R.id.jam_notif_title_big, fromName)
                setTextViewText(R.id.jam_notif_subtitle_big, subtitleExpanded)
                setTextViewText(R.id.jam_notif_accept, if (isInvite) "Join Jam" else "Accept & Jam")
                setOnClickPendingIntent(R.id.jam_notif_accept, acceptPending)
                setOnClickPendingIntent(R.id.jam_notif_decline, declinePending)
                if (avatar != null) {
                    setImageViewBitmap(R.id.jam_notif_avatar_big, avatar)
                } else {
                    setImageViewResource(R.id.jam_notif_avatar_big, R.drawable.ic_notification_small)
                }
            }

            val builder = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                Notification.Builder(context, JAM_CHANNEL_ID)
            } else {
                @Suppress("DEPRECATION")
                Notification.Builder(context)
            }

            builder
                .setSmallIcon(R.drawable.ic_notification_small)
                .setContentTitle("$fromName wants to jam")
                .setContentText(subtitleExpanded)
                .setContentIntent(openPending)
                .setDeleteIntent(declinePending)
                .setAutoCancel(true)
                .setOnlyAlertOnce(onlyAlertOnce)
                .setCategory(Notification.CATEGORY_SOCIAL)
                .setVisibility(Notification.VISIBILITY_PUBLIC)
                .setTimeoutAfter(75_000L)

            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
                builder.setCustomContentView(compactView)
                builder.setCustomBigContentView(expandedView)
                builder.setCustomHeadsUpContentView(expandedView)
            }

            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) {
                @Suppress("DEPRECATION")
                builder.setPriority(Notification.PRIORITY_HIGH)
            }

            return builder.build()
        }

        private fun downloadAndCircleCropAvatar(urlStr: String): Bitmap? {
            var connection: HttpURLConnection? = null
            var stream: InputStream? = null
            return try {
                connection = (URL(urlStr).openConnection() as HttpURLConnection).apply {
                    connectTimeout = 3500
                    readTimeout = 3500
                    instanceFollowRedirects = true
                    doInput = true
                }
                connection.connect()
                if (connection.responseCode !in 200..299) return null
                stream = connection.inputStream
                val raw = BitmapFactory.decodeStream(stream) ?: return null
                val size = 128
                val minSide = minOf(raw.width, raw.height)
                val xOff = (raw.width - minSide) / 2
                val yOff = (raw.height - minSide) / 2
                val output = Bitmap.createBitmap(size, size, Bitmap.Config.ARGB_8888)
                val canvas = Canvas(output)
                val paint = Paint(Paint.ANTI_ALIAS_FLAG)
                val dest = RectF(0f, 0f, size.toFloat(), size.toFloat())
                canvas.drawOval(dest, paint)
                paint.xfermode = PorterDuffXfermode(PorterDuff.Mode.SRC_IN)
                val srcRect = Rect(xOff, yOff, xOff + minSide, yOff + minSide)
                canvas.drawBitmap(raw, srcRect, dest, paint)
                if (raw !== output) raw.recycle()
                output
            } catch (_: Throwable) {
                null
            } finally {
                try { stream?.close() } catch (_: Exception) {}
                try { connection?.disconnect() } catch (_: Exception) {}
            }
        }

        fun startOrUpdateMetadata(
            context: Context,
            title: String,
            artist: String,
            artworkUrl: String,
            durationSec: Double
        ) {
            val intent = Intent(context, MediaPlaybackService::class.java).apply {
                action = ACTION_UPDATE_METADATA
                putExtra(EXTRA_TITLE, title)
                putExtra(EXTRA_ARTIST, artist)
                putExtra(EXTRA_ARTWORK_URL, artworkUrl)
                putExtra(EXTRA_DURATION, durationSec)
            }
            dispatchServiceIntent(context, intent, true)
        }

        fun updatePlaybackState(
            context: Context,
            isPlaying: Boolean,
            positionSec: Double
        ) {
            isPlayingNow = isPlaying
            val intent = Intent(context, MediaPlaybackService::class.java).apply {
                action = ACTION_UPDATE_STATE
                putExtra(EXTRA_IS_PLAYING, isPlaying)
                putExtra(EXTRA_POSITION, positionSec)
            }
            dispatchServiceIntent(context, intent, isPlaying || isForegroundSessionActive)
        }

        fun stopNotification(context: Context) {
            isPlayingNow = false
            isForegroundSessionActive = false
            isServiceRunningInForeground = false
            val intent = Intent(context, MediaPlaybackService::class.java).apply {
                action = ACTION_STOP
            }
            try {
                context.startService(intent)
            } catch (e: Exception) {
                e.printStackTrace()
            }
        }
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        cachedNotificationManager = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        createNotificationChannel()
        initCachedNotificationActions()
        initMediaSession()
        try {
            val filter = IntentFilter(AudioManager.ACTION_AUDIO_BECOMING_NOISY)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                registerReceiver(becomingNoisyReceiver, filter, Context.RECEIVER_NOT_EXPORTED)
            } else {
                registerReceiver(becomingNoisyReceiver, filter)
            }
            noisyReceiverRegistered = true
        } catch (t: Throwable) {
            android.util.Log.w("MediaPlaybackService", "becomingNoisyReceiver register error", t)
        }
    }

    private fun initCachedNotificationActions() {
        cachedContentIntent = PendingIntent.getActivity(
            this,
            0,
            Intent(this, MainActivity::class.java).apply {
                flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
            },
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
        cachedDeleteIntent = PendingIntent.getService(
            this,
            5,
            Intent(this, MediaPlaybackService::class.java).apply { action = ACTION_STOP },
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
        val prevIntent = PendingIntent.getService(
            this,
            1,
            Intent(this, MediaPlaybackService::class.java).apply { action = ACTION_PREVIOUS },
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
        cachedPrevAction = Notification.Action.Builder(
            Icon.createWithResource(this, R.drawable.ic_skip_previous),
            "Previous",
            prevIntent
        ).build()

        val playIntent = PendingIntent.getService(
            this,
            2,
            Intent(this, MediaPlaybackService::class.java).apply { action = ACTION_PLAY },
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
        cachedPlayAction = Notification.Action.Builder(
            Icon.createWithResource(this, R.drawable.ic_play_arrow),
            "Play",
            playIntent
        ).build()

        val pauseIntent = PendingIntent.getService(
            this,
            4,
            Intent(this, MediaPlaybackService::class.java).apply { action = ACTION_PAUSE },
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
        cachedPauseAction = Notification.Action.Builder(
            Icon.createWithResource(this, R.drawable.ic_pause),
            "Pause",
            pauseIntent
        ).build()

        val nextIntent = PendingIntent.getService(
            this,
            3,
            Intent(this, MediaPlaybackService::class.java).apply { action = ACTION_NEXT },
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
        cachedNextAction = Notification.Action.Builder(
            Icon.createWithResource(this, R.drawable.ic_skip_next),
            "Next",
            nextIntent
        ).build()
    }

    private fun acquireLocks() {
        try {
            if (wakeLock == null) {
                val powerManager = getSystemService(Context.POWER_SERVICE) as PowerManager
                wakeLock = powerManager.newWakeLock(
                    PowerManager.PARTIAL_WAKE_LOCK,
                    "Vibes:PlaybackWakeLock"
                ).apply {
                    setReferenceCounted(false)
                }
            }
            if (wakeLock?.isHeld == false) {
                wakeLock?.acquire(12 * 60 * 60 * 1000L) // 12 hours safe timeout; renewed by heartbeat
            }
        } catch (e: Exception) {
            e.printStackTrace()
        }

        try {
            if (wifiLock == null) {
                val wifiManager = applicationContext.getSystemService(Context.WIFI_SERVICE) as WifiManager
                val lockMode = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    WifiManager.WIFI_MODE_FULL_LOW_LATENCY
                } else {
                    @Suppress("DEPRECATION")
                    WifiManager.WIFI_MODE_FULL_HIGH_PERF
                }
                wifiLock = wifiManager.createWifiLock(
                    lockMode,
                    "Vibes:PlaybackWifiLock"
                ).apply {
                    setReferenceCounted(false)
                }
            }
            if (wifiLock?.isHeld == false) {
                wifiLock?.acquire()
            }
        } catch (e: Exception) {
            e.printStackTrace()
        }
    }

    private fun releaseLocks() {
        try {
            if (wakeLock?.isHeld == true) {
                wakeLock?.release()
            }
        } catch (_: Exception) {}
        try {
            if (wifiLock?.isHeld == true) {
                wifiLock?.release()
            }
        } catch (_: Exception) {}
    }

    private fun createNotificationChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val nm = cachedNotificationManager ?: (getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager)
            val channel = NotificationChannel(
                CHANNEL_ID,
                "Vibes Music Playback",
                NotificationManager.IMPORTANCE_LOW
            ).apply {
                description = "Shows currently playing music and playback controls"
                setShowBadge(false)
                lockscreenVisibility = Notification.VISIBILITY_PUBLIC
            }
            nm.createNotificationChannel(channel)
            ensureJamChannel(this, nm)
        }
    }

    private fun refreshBackgroundKeepalive(active: Boolean) {
        mainHandler.removeCallbacks(idleDetachRunnable)
        mainHandler.removeCallbacks(keepaliveRunnable)
        if (active) {
            isForegroundSessionActive = true
            acquireLocks()
            mainHandler.postDelayed(keepaliveRunnable, LOCK_RENEW_INTERVAL_MS)
        } else {
            // Keep foreground & locks during song switches / stalls / brief pauses; detach only after 10 min idle
            mainHandler.postDelayed(idleDetachRunnable, IDLE_PAUSE_DETACH_MS)
        }
    }

    private fun initMediaSession() {
        mediaSession = MediaSession(this, "VibesMediaSession")
        mediaSession.setCallback(object : MediaSession.Callback() {
            override fun onPlay() {
                MainActivity.sendMediaCommand("play")
            }

            override fun onPause() {
                MainActivity.sendMediaCommand("pause")
            }

            override fun onSkipToNext() {
                MainActivity.sendMediaCommand("next")
            }

            override fun onSkipToPrevious() {
                MainActivity.sendMediaCommand("prev")
            }

            override fun onSeekTo(pos: Long) {
                val sec = pos / 1000.0
                currentPositionSec = sec
                updatePlaybackStateInSession()
                MainActivity.sendMediaCommand("seek", sec)
            }

            override fun onStop() {
                MainActivity.sendMediaCommand("pause")
                stopForegroundService()
            }
        })

        val contentIntent = PendingIntent.getActivity(
            this,
            0,
            Intent(this, MainActivity::class.java).apply {
                flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
            },
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
        mediaSession.setSessionActivity(contentIntent)
        mediaSession.isActive = true
    }

    private fun startForegroundSync(notification: Notification) {
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                startForeground(
                    NOTIFICATION_ID,
                    notification,
                    ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK
                )
            } else {
                startForeground(NOTIFICATION_ID, notification)
            }
            isForegroundStarted = true
            isServiceRunningInForeground = true
        } catch (e: Exception) {
            android.util.Log.w("MediaPlaybackService", "startForegroundSync error", e)
            try {
                val nm = cachedNotificationManager ?: (getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager)
                nm.notify(NOTIFICATION_ID, notification)
            } catch (_: Exception) {}
        }
    }

    private fun stopForegroundDetachSync() {
        isForegroundStarted = false
        isServiceRunningInForeground = false
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
                stopForeground(STOP_FOREGROUND_DETACH)
            } else {
                @Suppress("DEPRECATION")
                stopForeground(false)
            }
        } catch (_: Exception) {}
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val action = intent?.action ?: return START_NOT_STICKY
        val requireForeground = intent.getBooleanExtra(EXTRA_REQUIRE_FOREGROUND, false)
        var calledStartFg = false

        when (action) {
            ACTION_PLAY -> {
                MainActivity.sendMediaCommand("play")
            }
            ACTION_PAUSE -> {
                MainActivity.sendMediaCommand("pause")
            }
            ACTION_TOGGLE -> {
                MainActivity.sendMediaCommand("toggle")
            }
            ACTION_NEXT -> {
                MainActivity.sendMediaCommand("next")
            }
            ACTION_PREVIOUS -> {
                MainActivity.sendMediaCommand("prev")
            }
            ACTION_STOP -> {
                if (requireForeground && !isForegroundStarted) {
                    synchronized(stateLock) {
                        startForegroundSync(buildNotification())
                    }
                    calledStartFg = true
                }
                stopForegroundService()
                return START_NOT_STICKY
            }
            ACTION_UPDATE_METADATA -> {
                isServiceStopped = false
                isForegroundSessionActive = true
                var title = intent.getStringExtra(EXTRA_TITLE) ?: currentTitle
                var artist = intent.getStringExtra(EXTRA_ARTIST) ?: currentArtist
                val artUrl = intent.getStringExtra(EXTRA_ARTWORK_URL) ?: currentArtworkUrl
                val dur = intent.getDoubleExtra(EXTRA_DURATION, currentDurationSec)

                if ((artist.isBlank() || artist.equals("Unknown Artist", ignoreCase = true) || artist.equals("Playing music", ignoreCase = true)) && title.contains(" - ")) {
                    val parts = title.split(" - ", limit = 2)
                    if (parts.size == 2 && parts[0].isNotBlank() && parts[1].isNotBlank()) {
                        artist = parts[0].trim()
                        title = parts[1].trim()
                    }
                }
                if (title.isBlank()) title = "Vibes"
                if (artist.isBlank()) artist = "Playing music"

                var artChanged = false
                var initialNotif: Notification? = null
                synchronized(stateLock) {
                    artChanged = artUrl != currentArtworkUrl
                    currentTitle = title
                    currentArtist = artist
                    currentDurationSec = dur
                    currentArtworkUrl = artUrl
                    if (artChanged) {
                        currentArtworkBitmap = null
                        currentNotificationBitmap = null
                    }
                    if (requireForeground || !isForegroundStarted) {
                        lastNotifKey = buildNotifKeyLocked()
                        initialNotif = buildNotification()
                    }
                }

                // Android O+ requires startForeground() synchronously on every startForegroundService()
                if (initialNotif != null) {
                    startForegroundSync(initialNotif!!)
                    calledStartFg = true
                }

                refreshBackgroundKeepalive(isPlaying || isTrackLoading)

                stateExecutor.execute {
                    if (isServiceStopped) return@execute
                    var notif: Notification? = null
                    synchronized(stateLock) {
                        updateMediaSessionMetadata()
                        val nextKey = buildNotifKeyLocked()
                        if (nextKey != lastNotifKey) {
                            lastNotifKey = nextKey
                            notif = buildNotification()
                        }
                    }
                    if (notif != null && !isServiceStopped) {
                        postNotification(notif!!)
                    }
                }

                if (artChanged) {
                    loadArtworkAsync(artUrl)
                }
            }
            ACTION_SET_LOADING -> {
                isServiceStopped = false
                isTrackLoading = intent.getBooleanExtra(EXTRA_IS_LOADING, false)
                var initialNotif: Notification? = null
                synchronized(stateLock) {
                    if (requireForeground || isTrackLoading || !isForegroundStarted) {
                        lastNotifKey = buildNotifKeyLocked()
                        initialNotif = buildNotification()
                    }
                }
                if (initialNotif != null) {
                    startForegroundSync(initialNotif!!)
                    calledStartFg = true
                }
                refreshBackgroundKeepalive(isPlaying || isTrackLoading)
            }
            ACTION_UPDATE_STATE -> {
                isServiceStopped = false
                val playing = intent.getBooleanExtra(EXTRA_IS_PLAYING, isPlaying)
                val pos = intent.getDoubleExtra(EXTRA_POSITION, currentPositionSec)
                isPlayingNow = playing
                if (playing) {
                    isTrackLoading = false
                    isForegroundSessionActive = true
                }

                var initialNotif: Notification? = null
                synchronized(stateLock) {
                    isPlaying = playing
                    currentPositionSec = pos
                    if (requireForeground || ((playing || isForegroundSessionActive) && !isForegroundStarted)) {
                        lastNotifKey = buildNotifKeyLocked()
                        initialNotif = buildNotification()
                    }
                }

                if (initialNotif != null) {
                    startForegroundSync(initialNotif!!)
                    calledStartFg = true
                }

                refreshBackgroundKeepalive(playing || isTrackLoading)

                stateExecutor.execute {
                    if (isServiceStopped) return@execute
                    var notif: Notification? = null
                    synchronized(stateLock) {
                        updatePlaybackStateInSession()
                        val nextKey = buildNotifKeyLocked()
                        if (nextKey != lastNotifKey) {
                            lastNotifKey = nextKey
                            notif = buildNotification()
                        }
                    }
                    if (notif != null && !isServiceStopped) {
                        postNotification(notif!!)
                    }
                }
            }
        }

        if (requireForeground && !calledStartFg && !isServiceStopped) {
            synchronized(stateLock) {
                startForegroundSync(buildNotification())
            }
        }

        return START_NOT_STICKY
    }

    private fun cropAndScaleBitmap(src: Bitmap, targetSize: Int = 600): Bitmap {
        val width = src.width
        val height = src.height
        if (width <= 0 || height <= 0) return src

        val cropSize = minOf(width, height)
        val xOffset = (width - cropSize) / 2
        val yOffset = (height - cropSize) / 2

        val cropped = if (width != cropSize || height != cropSize) {
            try {
                Bitmap.createBitmap(src, xOffset, yOffset, cropSize, cropSize)
            } catch (e: Exception) {
                src
            }
        } else {
            src
        }

        val finalSize = minOf(targetSize, cropped.width)
        return if (cropped.width != finalSize || cropped.height != finalSize) {
            try {
                val scaled = Bitmap.createScaledBitmap(cropped, finalSize, finalSize, true)
                if (cropped != src && cropped != scaled) {
                    cropped.recycle()
                }
                scaled
            } catch (e: Exception) {
                cropped
            }
        } else {
            cropped
        }
    }

    private fun fetchAndPrepareBitmap(urlStr: String): Bitmap? {
        if (urlStr.isBlank()) return null

        // 1. Local file path check
        if (urlStr.startsWith("file://") || urlStr.startsWith("/")) {
            try {
                val path = if (urlStr.startsWith("file://")) urlStr.removePrefix("file://") else urlStr
                val file = java.io.File(path)
                if (file.exists() && file.canRead()) {
                    val options = BitmapFactory.Options().apply {
                        inPreferredConfig = Bitmap.Config.RGB_565
                    }
                    val decoded = BitmapFactory.decodeFile(file.absolutePath, options)
                    if (decoded != null && decoded.width > 0 && decoded.height > 0) {
                        return cropAndScaleBitmap(decoded)
                    }
                }
            } catch (e: Exception) {
                android.util.Log.w("MediaPlaybackService", "Failed to decode local artwork", e)
            }
        }

        // 2. Build candidate URLs for remote image with automatic quality & 404 fallbacks
        val candidates = mutableListOf<String>()
        candidates.add(urlStr)

        if (urlStr.contains("googleusercontent.com")) {
            val highRes = urlStr.replace(Regex("=w\\d+-h\\d+[^?#]*"), "=w1200-h1200-l90-rj")
                .replace(Regex("=s\\d+[^?#]*"), "=w1200-h1200")
            if (highRes != urlStr && !candidates.contains(highRes)) {
                candidates.add(0, highRes)
            }
        }

        val ytMatch = Regex("(?:/vi/|vi_webp/|vi%2F)([a-zA-Z0-9_-]{11})").find(urlStr)
        val videoId = ytMatch?.groupValues?.getOrNull(1)
        if (!videoId.isNullOrBlank()) {
            val maxres = "https://i.ytimg.com/vi/$videoId/maxresdefault.jpg"
            val hq720 = "https://i.ytimg.com/vi/$videoId/hq720.jpg"
            val hq = "https://i.ytimg.com/vi/$videoId/hqdefault.jpg"
            val mq = "https://i.ytimg.com/vi/$videoId/mqdefault.jpg"

            if (!candidates.contains(maxres)) candidates.add(0, maxres)
            if (!candidates.contains(hq720)) candidates.add(hq720)
            if (!candidates.contains(hq)) candidates.add(hq)
            if (!candidates.contains(mq)) candidates.add(mq)
        }

        for (candidate in candidates) {
            var connection: HttpURLConnection? = null
            var stream: InputStream? = null
            try {
                val url = URL(candidate)
                connection = (url.openConnection() as HttpURLConnection).apply {
                    connectTimeout = 4000
                    readTimeout = 4000
                    instanceFollowRedirects = true
                    doInput = true
                    setRequestProperty(
                        "User-Agent",
                        "Mozilla/5.0 (Linux; Android 14; Mobile) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Mobile Safari/537.36"
                    )
                    setRequestProperty("Accept", "image/webp,image/apng,image/jpeg,image/*,*/*;q=0.8")
                }
                connection.connect()
                val code = connection.responseCode
                if (code in 200..299) {
                    stream = connection.inputStream
                    val options = BitmapFactory.Options().apply {
                        inPreferredConfig = Bitmap.Config.RGB_565
                    }
                    val decoded = BitmapFactory.decodeStream(stream, null, options)
                    if (decoded != null && decoded.width > 0 && decoded.height > 0) {
                        return cropAndScaleBitmap(decoded)
                    }
                }
            } catch (_: Throwable) {
                // Try next candidate
            } finally {
                try { stream?.close() } catch (_: Exception) {}
                try { connection?.disconnect() } catch (_: Exception) {}
            }
        }

        return null
    }

    private fun loadArtworkAsync(urlStr: String) {
        currentArtworkTargetUrl = urlStr
        if (urlStr.isBlank()) {
            stateExecutor.execute {
                val notif: Notification
                synchronized(stateLock) {
                    currentArtworkBitmap = null
                    currentNotificationBitmap = null
                    updateMediaSessionMetadata()
                    lastNotifKey = buildNotifKeyLocked()
                    notif = buildNotification()
                }
                if (!isServiceStopped) {
                    postNotification(notif)
                }
            }
            return
        }

        imageExecutor.execute {
            val bitmap = fetchAndPrepareBitmap(urlStr)
            val notifBitmap = bitmap?.let { cropAndScaleBitmap(it, 256) }
            stateExecutor.execute {
                if (currentArtworkTargetUrl == urlStr && !isServiceStopped) {
                    val notif: Notification
                    synchronized(stateLock) {
                        currentArtworkBitmap = bitmap
                        currentNotificationBitmap = notifBitmap
                        updateMediaSessionMetadata()
                        lastNotifKey = buildNotifKeyLocked()
                        notif = buildNotification()
                    }
                    if (!isServiceStopped) {
                        postNotification(notif)
                    }
                }
            }
        }
    }

    private fun updateMediaSessionMetadata() {
        val metaBuilder = MediaMetadata.Builder()
            .putString(MediaMetadata.METADATA_KEY_TITLE, currentTitle)
            .putString(MediaMetadata.METADATA_KEY_ARTIST, currentArtist)
            .putString(MediaMetadata.METADATA_KEY_ALBUM_ARTIST, currentArtist)
            .putString(MediaMetadata.METADATA_KEY_ALBUM, currentArtist)
            .putString(MediaMetadata.METADATA_KEY_DISPLAY_TITLE, currentTitle)
            .putString(MediaMetadata.METADATA_KEY_DISPLAY_SUBTITLE, currentArtist)
            .putString(MediaMetadata.METADATA_KEY_DISPLAY_DESCRIPTION, currentArtist)
            .putLong(MediaMetadata.METADATA_KEY_DURATION, (currentDurationSec * 1000).toLong())

        currentArtworkBitmap?.let { bmp ->
            metaBuilder.putBitmap(MediaMetadata.METADATA_KEY_ALBUM_ART, bmp)
            metaBuilder.putBitmap(MediaMetadata.METADATA_KEY_ART, bmp)
            metaBuilder.putBitmap(MediaMetadata.METADATA_KEY_DISPLAY_ICON, bmp)
        }

        if (currentArtworkUrl.isNotBlank()) {
            metaBuilder.putString(MediaMetadata.METADATA_KEY_ALBUM_ART_URI, currentArtworkUrl)
            metaBuilder.putString(MediaMetadata.METADATA_KEY_ART_URI, currentArtworkUrl)
            metaBuilder.putString(MediaMetadata.METADATA_KEY_DISPLAY_ICON_URI, currentArtworkUrl)
        }

        mediaSession.setMetadata(metaBuilder.build())
    }

    private fun updatePlaybackStateInSession() {
        val actions = PlaybackState.ACTION_PLAY or
            PlaybackState.ACTION_PAUSE or
            PlaybackState.ACTION_PLAY_PAUSE or
            PlaybackState.ACTION_SKIP_TO_NEXT or
            PlaybackState.ACTION_SKIP_TO_PREVIOUS or
            PlaybackState.ACTION_SEEK_TO or
            PlaybackState.ACTION_STOP

        val state = if (isPlaying) PlaybackState.STATE_PLAYING else PlaybackState.STATE_PAUSED
        val speed = if (isPlaying) 1.0f else 0.0f
        val posMs = (currentPositionSec * 1000).toLong()

        val stateBuilder = PlaybackState.Builder()
            .setActions(actions)
            .setState(state, posMs, speed, SystemClock.elapsedRealtime())

        mediaSession.setPlaybackState(stateBuilder.build())
    }

    private fun buildNotification(): Notification {
        val contentIntent = cachedContentIntent ?: PendingIntent.getActivity(
            this,
            0,
            Intent(this, MainActivity::class.java).apply {
                flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
            },
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )

        val prevAction = cachedPrevAction ?: Notification.Action.Builder(
            Icon.createWithResource(this, R.drawable.ic_skip_previous),
            "Previous",
            PendingIntent.getService(
                this,
                1,
                Intent(this, MediaPlaybackService::class.java).apply { action = ACTION_PREVIOUS },
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
            )
        ).build()

        val playPauseAction = if (isPlaying) {
            cachedPauseAction ?: Notification.Action.Builder(
                Icon.createWithResource(this, R.drawable.ic_pause),
                "Pause",
                PendingIntent.getService(
                    this,
                    4,
                    Intent(this, MediaPlaybackService::class.java).apply { action = ACTION_PAUSE },
                    PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
                )
            ).build()
        } else {
            cachedPlayAction ?: Notification.Action.Builder(
                Icon.createWithResource(this, R.drawable.ic_play_arrow),
                "Play",
                PendingIntent.getService(
                    this,
                    2,
                    Intent(this, MediaPlaybackService::class.java).apply { action = ACTION_PLAY },
                    PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
                )
            ).build()
        }

        val nextAction = cachedNextAction ?: Notification.Action.Builder(
            Icon.createWithResource(this, R.drawable.ic_skip_next),
            "Next",
            PendingIntent.getService(
                this,
                3,
                Intent(this, MediaPlaybackService::class.java).apply { action = ACTION_NEXT },
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
            )
        ).build()

        // MediaStyle Notification
        val mediaStyle = Notification.MediaStyle()
            .setMediaSession(mediaSession.sessionToken)
            .setShowActionsInCompactView(0, 1, 2)

        val builder = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            Notification.Builder(this, CHANNEL_ID)
        } else {
            @Suppress("DEPRECATION")
            Notification.Builder(this)
        }

        builder
            .setStyle(mediaStyle)
            .setSmallIcon(R.drawable.ic_notification_small)
            .setContentTitle(currentTitle.ifEmpty { "Vibes" })
            .setContentText(currentArtist.ifEmpty { "Playing music" })
            .setSubText("Vibes")
            .setContentIntent(contentIntent)
            .setDeleteIntent(cachedDeleteIntent)
            .setVisibility(Notification.VISIBILITY_PUBLIC)
            .setOngoing(isPlaying || isTrackLoading)
            .setShowWhen(false)
            .addAction(prevAction)
            .addAction(playPauseAction)
            .addAction(nextAction)

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            builder.setColorized(true)
        }

        (currentNotificationBitmap ?: currentArtworkBitmap)?.let {
            builder.setLargeIcon(it)
        }

        return builder.build()
    }

    private fun postNotification(notification: Notification) {
        if (isServiceStopped) return
        try {
            val nm = cachedNotificationManager ?: (getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager)
            nm.notify(NOTIFICATION_ID, notification)
        } catch (_: Exception) {}
    }

    override fun onTaskRemoved(rootIntent: Intent?) {
        super.onTaskRemoved(rootIntent)
        if (!isPlaying && !isPlayingNow && !isTrackLoading) {
            stopForegroundService()
        }
    }

    private fun stopForegroundService() {
        if (Looper.myLooper() != Looper.getMainLooper()) {
            mainHandler.post { stopForegroundService() }
            return
        }
        isServiceStopped = true
        isPlayingNow = false
        isTrackLoading = false
        isForegroundSessionActive = false
        isForegroundStarted = false
        isServiceRunningInForeground = false
        mainHandler.removeCallbacksAndMessages(null)
        synchronized(stateLock) {
            currentArtworkBitmap = null
            currentNotificationBitmap = null
            currentArtworkTargetUrl = ""
            lastNotifKey = null
        }
        releaseLocks()
        try {
            MainActivity.sendMediaCommand("pause")
        } catch (_: Exception) {}
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
                stopForeground(STOP_FOREGROUND_REMOVE)
            } else {
                @Suppress("DEPRECATION")
                stopForeground(true)
            }
        } catch (_: Exception) {}
        try {
            val nm = cachedNotificationManager ?: (getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager)
            nm.cancel(NOTIFICATION_ID)
        } catch (_: Exception) {}
        if (::mediaSession.isInitialized) {
            try {
                mediaSession.isActive = false
                mediaSession.release()
            } catch (_: Exception) {}
        }
        stopSelf()
    }

    override fun onDestroy() {
        super.onDestroy()
        isPlayingNow = false
        isTrackLoading = false
        isForegroundSessionActive = false
        isServiceRunningInForeground = false
        mainHandler.removeCallbacksAndMessages(null)
        if (noisyReceiverRegistered) {
            noisyReceiverRegistered = false
            try {
                unregisterReceiver(becomingNoisyReceiver)
            } catch (_: Exception) {}
        }
        releaseLocks()
        imageExecutor.shutdown()
        stateExecutor.shutdown()
        if (::mediaSession.isInitialized) {
            mediaSession.isActive = false
            mediaSession.release()
        }
    }
}
