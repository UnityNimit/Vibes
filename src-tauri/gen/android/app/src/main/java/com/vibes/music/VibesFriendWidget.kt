package com.vibes.music

import android.app.PendingIntent
import android.appwidget.AppWidgetManager
import android.appwidget.AppWidgetProvider
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.BitmapShader
import android.graphics.Canvas
import android.graphics.Paint
import android.graphics.RectF
import android.graphics.Shader
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.view.View
import android.widget.RemoteViews
import android.widget.Toast
import org.json.JSONObject
import java.io.InputStream
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.Executors

class VibesFriendWidget : AppWidgetProvider() {

    override fun onUpdate(
        context: Context,
        appWidgetManager: AppWidgetManager,
        appWidgetIds: IntArray
    ) {
        val appCtx = context.applicationContext ?: context
        for (appWidgetId in appWidgetIds) {
            try {
                renderWidget(appCtx, appWidgetManager, appWidgetId)
            } catch (t: Throwable) {
                android.util.Log.w("VibesFriendWidget", "onUpdate error for id=$appWidgetId", t)
            }
        }
    }

    override fun onAppWidgetOptionsChanged(
        context: Context,
        appWidgetManager: AppWidgetManager,
        appWidgetId: Int,
        newOptions: Bundle
    ) {
        super.onAppWidgetOptionsChanged(context, appWidgetManager, appWidgetId, newOptions)
        val appCtx = context.applicationContext ?: context
        try {
            renderWidget(appCtx, appWidgetManager, appWidgetId)
        } catch (t: Throwable) {
            android.util.Log.w("VibesFriendWidget", "onAppWidgetOptionsChanged error", t)
        }
    }

    override fun onReceive(context: Context, intent: Intent) {
        try {
            super.onReceive(context, intent)
        } catch (t: Throwable) {
            android.util.Log.w("VibesFriendWidget", "super.onReceive error", t)
        }

        if (intent.action == ACTION_WIDGET_REACT) {
            val appCtx = context.applicationContext ?: context
            val emoji = intent.getStringExtra(EXTRA_EMOJI)?.takeIf { it.isNotBlank() } ?: return
            val friendSub = intent.getStringExtra(EXTRA_FRIEND_SUB) ?: ""
            val friendName = intent.getStringExtra(EXTRA_FRIEND_NAME) ?: "friend"

            try {
                val prefs = appCtx.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
                val payload = JSONObject().apply {
                    put("emoji", emoji)
                    put("friendSub", friendSub)
                    put("friendName", friendName)
                    put("ts", System.currentTimeMillis())
                }.toString()
                prefs.edit().putString(KEY_PENDING_REACTION, payload).apply()
            } catch (t: Throwable) {
                android.util.Log.w("VibesFriendWidget", "persist reaction error", t)
            }

            try {
                MainActivity.deliverWidgetReactionIfAlive(emoji, friendSub, friendName)
            } catch (t: Throwable) {
                android.util.Log.w("VibesFriendWidget", "deliver reaction error", t)
            }

            val msg = if (friendName.isNotBlank() && friendSub.isNotBlank()) {
                "Sent $emoji to $friendName"
            } else {
                "Vibing $emoji"
            }
            mainHandler.post {
                try {
                    Toast.makeText(appCtx, msg, Toast.LENGTH_SHORT).show()
                } catch (_: Throwable) {}
            }
        }
    }

    private data class WidgetState(
        val label: String = "VIBES",
        val title: String = "Open Vibes",
        val subtitle: String = "See what friends are playing",
        val artUrl: String = "",
        val friendSub: String = "",
        val friendName: String = "",
        val isLive: Boolean = false
    )

    companion object {
        const val PREFS_NAME = "vibes_widget_prefs"
        const val KEY_STATE_JSON = "widget_state_json"
        const val KEY_PENDING_REACTION = "widget_pending_reaction"
        const val ACTION_WIDGET_REACT = "com.vibes.music.ACTION_WIDGET_REACT"
        const val EXTRA_EMOJI = "extra_emoji"
        const val EXTRA_FRIEND_SUB = "extra_friend_sub"
        const val EXTRA_FRIEND_NAME = "extra_friend_name"

        private val mainHandler = Handler(Looper.getMainLooper())
        private val artExecutor = Executors.newSingleThreadExecutor()
        private val cacheLock = Any()
        private var cachedArtUrl: String = ""
        private var cachedArtBitmap: Bitmap? = null

        fun refreshAll(context: Context) {
            val appCtx = context.applicationContext ?: context
            try {
                val manager = AppWidgetManager.getInstance(appCtx) ?: return
                val ids = manager.getAppWidgetIds(ComponentName(appCtx, VibesFriendWidget::class.java))
                if (ids == null || ids.isEmpty()) return
                for (id in ids) {
                    try {
                        renderWidget(appCtx, manager, id)
                    } catch (t: Throwable) {
                        android.util.Log.w("VibesFriendWidget", "renderWidget failed id=$id", t)
                    }
                }
            } catch (t: Throwable) {
                android.util.Log.w("VibesFriendWidget", "refreshAll failed", t)
            }
        }

        private fun readState(context: Context): WidgetState {
            val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            val raw = prefs.getString(KEY_STATE_JSON, null)
            if (raw.isNullOrBlank()) return WidgetState()
            return try {
                val obj = JSONObject(raw)
                WidgetState(
                    label = obj.optString("label", "VIBES").ifBlank { "VIBES" }.take(40),
                    title = obj.optString("title", "Open Vibes").ifBlank { "Open Vibes" }.take(80),
                    subtitle = obj.optString("subtitle", "See what friends are playing").take(80),
                    artUrl = obj.optString("artUrl", "").trim().take(1024),
                    friendSub = obj.optString("friendSub", "").take(128),
                    friendName = obj.optString("friendName", "").take(60),
                    isLive = obj.optBoolean("isLive", false)
                )
            } catch (_: Throwable) {
                WidgetState()
            }
        }

        private fun buildFullRemoteViews(
            context: Context,
            appWidgetId: Int,
            state: WidgetState,
            artBitmap: Bitmap?
        ): RemoteViews {
            val views = RemoteViews(context.packageName, R.layout.vibes_friend_widget)
            views.setTextViewText(R.id.widget_label, state.label)
            views.setTextViewText(R.id.widget_title, state.title)
            views.setTextViewText(R.id.widget_subtitle, state.subtitle)
            views.setViewVisibility(R.id.widget_live_dot, if (state.isLive) View.VISIBLE else View.GONE)

            if (artBitmap != null && !artBitmap.isRecycled) {
                views.setImageViewBitmap(R.id.widget_art, artBitmap)
            } else {
                views.setImageViewResource(R.id.widget_art, R.drawable.widget_default_art)
            }

            val piFlags = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
            } else {
                PendingIntent.FLAG_UPDATE_CURRENT
            }

            val openIntent = Intent(context, MainActivity::class.java).apply {
                action = Intent.ACTION_MAIN
                addCategory(Intent.CATEGORY_LAUNCHER)
                data = Uri.parse("vibes-widget://open/$appWidgetId")
                flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP
            }
            val openPending = PendingIntent.getActivity(context, appWidgetId * 10, openIntent, piFlags)
            views.setOnClickPendingIntent(R.id.widget_root, openPending)

            views.setOnClickPendingIntent(
                R.id.widget_react_fire,
                buildReactionPendingIntent(context, appWidgetId, 1, "🔥", state.friendSub, state.friendName, piFlags)
            )
            views.setOnClickPendingIntent(
                R.id.widget_react_heart,
                buildReactionPendingIntent(context, appWidgetId, 2, "❤️", state.friendSub, state.friendName, piFlags)
            )
            views.setOnClickPendingIntent(
                R.id.widget_react_sparkle,
                buildReactionPendingIntent(context, appWidgetId, 3, "✨", state.friendSub, state.friendName, piFlags)
            )
            return views
        }

        private fun renderWidget(
            context: Context,
            manager: AppWidgetManager,
            appWidgetId: Int
        ) {
            val state = readState(context)
            val cached: Bitmap? = synchronized(cacheLock) {
                val bmp = cachedArtBitmap
                if (state.artUrl.isNotBlank() && state.artUrl == cachedArtUrl && bmp != null && !bmp.isRecycled) {
                    bmp
                } else {
                    null
                }
            }

            // Always send a complete RemoteViews (avoids partial-update crashes on OEM launchers)
            val initialViews = buildFullRemoteViews(context, appWidgetId, state, cached)
            manager.updateAppWidget(appWidgetId, initialViews)

            if (cached != null) return
            val artUrl = state.artUrl
            if (!(artUrl.startsWith("https://") || artUrl.startsWith("http://"))) return

            val appCtx = context.applicationContext ?: context
            artExecutor.execute {
                val bmp = downloadAndRoundBitmap(artUrl, 128) ?: return@execute
                synchronized(cacheLock) {
                    cachedArtUrl = artUrl
                    cachedArtBitmap = bmp
                }
                mainHandler.post {
                    try {
                        val m = AppWidgetManager.getInstance(appCtx) ?: return@post
                        if (m.getAppWidgetInfo(appWidgetId) == null) return@post
                        val latestState = readState(appCtx)
                        if (latestState.artUrl != artUrl) return@post
                        val fullViews = buildFullRemoteViews(appCtx, appWidgetId, latestState, bmp)
                        m.updateAppWidget(appWidgetId, fullViews)
                    } catch (t: Throwable) {
                        android.util.Log.w("VibesFriendWidget", "async art update failed", t)
                    }
                }
            }
        }

        private fun buildReactionPendingIntent(
            context: Context,
            widgetId: Int,
            slot: Int,
            emoji: String,
            friendSub: String,
            friendName: String,
            flags: Int
        ): PendingIntent {
            val intent = Intent(context, VibesFriendWidget::class.java).apply {
                action = ACTION_WIDGET_REACT
                data = Uri.parse("vibes-widget://react/$widgetId/$slot")
                putExtra(EXTRA_EMOJI, emoji)
                putExtra(EXTRA_FRIEND_SUB, friendSub)
                putExtra(EXTRA_FRIEND_NAME, friendName)
            }
            return PendingIntent.getBroadcast(context, widgetId * 10 + slot, intent, flags)
        }

        private fun downloadAndRoundBitmap(urlStr: String, sizePx: Int): Bitmap? {
            var conn: HttpURLConnection? = null
            var input: InputStream? = null
            var decoded: Bitmap? = null
            var scaled: Bitmap? = null
            var cropped: Bitmap? = null
            return try {
                conn = (URL(urlStr).openConnection() as HttpURLConnection).apply {
                    connectTimeout = 4000
                    readTimeout = 4000
                    instanceFollowRedirects = true
                    setRequestProperty("User-Agent", "Vibes/1.0")
                }
                input = conn.inputStream
                decoded = BitmapFactory.decodeStream(input) ?: return null
                if (decoded.width <= 0 || decoded.height <= 0) return null

                val scale = maxOf(
                    sizePx.toFloat() / decoded.width.toFloat(),
                    sizePx.toFloat() / decoded.height.toFloat()
                )
                val sw = (decoded.width * scale).toInt().coerceAtLeast(1)
                val sh = (decoded.height * scale).toInt().coerceAtLeast(1)
                scaled = Bitmap.createScaledBitmap(decoded, sw, sh, true)

                val xOff = ((sw - sizePx) / 2).coerceIn(0, (scaled.width - 1).coerceAtLeast(0))
                val yOff = ((sh - sizePx) / 2).coerceIn(0, (scaled.height - 1).coerceAtLeast(0))
                val cropW = minOf(sizePx, scaled.width - xOff).coerceAtLeast(1)
                val cropH = minOf(sizePx, scaled.height - yOff).coerceAtLeast(1)
                cropped = Bitmap.createBitmap(scaled, xOff, yOff, cropW, cropH)

                val out = Bitmap.createBitmap(sizePx, sizePx, Bitmap.Config.ARGB_8888)
                val canvas = Canvas(out)
                val paint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
                    shader = BitmapShader(cropped, Shader.TileMode.CLAMP, Shader.TileMode.CLAMP)
                }
                canvas.drawRoundRect(
                    RectF(0f, 0f, sizePx.toFloat(), sizePx.toFloat()),
                    sizePx * 0.24f,
                    sizePx * 0.24f,
                    paint
                )
                out
            } catch (_: Throwable) {
                null
            } finally {
                try { input?.close() } catch (_: Throwable) {}
                try { conn?.disconnect() } catch (_: Throwable) {}
                try { if (cropped != null && cropped !== scaled && !cropped.isRecycled) cropped.recycle() } catch (_: Throwable) {}
                try { if (scaled != null && scaled !== decoded && !scaled.isRecycled) scaled.recycle() } catch (_: Throwable) {}
                try { if (decoded != null && !decoded.isRecycled) decoded.recycle() } catch (_: Throwable) {}
            }
        }
    }
}
