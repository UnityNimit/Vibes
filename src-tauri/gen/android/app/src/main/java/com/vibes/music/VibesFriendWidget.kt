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
import android.os.Build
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
        for (appWidgetId in appWidgetIds) {
            renderWidget(context, appWidgetManager, appWidgetId)
        }
    }

    override fun onReceive(context: Context, intent: Intent) {
        super.onReceive(context, intent)
        if (intent.action == ACTION_WIDGET_REACT) {
            val emoji = intent.getStringExtra(EXTRA_EMOJI) ?: return
            val friendSub = intent.getStringExtra(EXTRA_FRIEND_SUB) ?: ""
            val friendName = intent.getStringExtra(EXTRA_FRIEND_NAME) ?: "friend"

            val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            val payload = JSONObject().apply {
                put("emoji", emoji)
                put("friendSub", friendSub)
                put("friendName", friendName)
                put("ts", System.currentTimeMillis())
            }.toString()
            prefs.edit().putString(KEY_PENDING_REACTION, payload).apply()

            MainActivity.deliverWidgetReactionIfAlive(emoji, friendSub, friendName)

            val msg = if (friendName.isNotBlank() && friendSub.isNotBlank()) {
                "Sent $emoji to $friendName"
            } else {
                "Vibing $emoji"
            }
            try {
                Toast.makeText(context, msg, Toast.LENGTH_SHORT).show()
            } catch (_: Throwable) {}
        }
    }

    companion object {
        const val PREFS_NAME = "vibes_widget_prefs"
        const val KEY_STATE_JSON = "widget_state_json"
        const val KEY_PENDING_REACTION = "widget_pending_reaction"
        const val ACTION_WIDGET_REACT = "com.vibes.music.ACTION_WIDGET_REACT"
        const val EXTRA_EMOJI = "extra_emoji"
        const val EXTRA_FRIEND_SUB = "extra_friend_sub"
        const val EXTRA_FRIEND_NAME = "extra_friend_name"

        private val artExecutor = Executors.newSingleThreadExecutor()
        @Volatile
        private var cachedArtUrl: String = ""
        @Volatile
        private var cachedArtBitmap: Bitmap? = null

        fun refreshAll(context: Context) {
            try {
                val manager = AppWidgetManager.getInstance(context)
                val ids = manager.getAppWidgetIds(ComponentName(context, VibesFriendWidget::class.java))
                if (ids.isEmpty()) return
                for (id in ids) {
                    renderWidget(context, manager, id)
                }
            } catch (t: Throwable) {
                android.util.Log.w("VibesFriendWidget", "refreshAll failed", t)
            }
        }

        private fun renderWidget(
            context: Context,
            manager: AppWidgetManager,
            appWidgetId: Int
        ) {
            val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            val raw = prefs.getString(KEY_STATE_JSON, null)

            var label = "VIBES"
            var title = "Open Vibes"
            var subtitle = "See what friends are playing"
            var artUrl = ""
            var friendSub = ""
            var friendName = ""
            var isLive = false

            if (!raw.isNullOrBlank()) {
                try {
                    val obj = JSONObject(raw)
                    label = obj.optString("label", label).ifBlank { "VIBES" }
                    title = obj.optString("title", title).ifBlank { "Open Vibes" }
                    subtitle = obj.optString("subtitle", subtitle)
                    artUrl = obj.optString("artUrl", "")
                    friendSub = obj.optString("friendSub", "")
                    friendName = obj.optString("friendName", "")
                    isLive = obj.optBoolean("isLive", false)
                } catch (_: Throwable) {}
            }

            val views = RemoteViews(context.packageName, R.layout.vibes_friend_widget)
            views.setTextViewText(R.id.widget_label, label)
            views.setTextViewText(R.id.widget_title, title)
            views.setTextViewText(R.id.widget_subtitle, subtitle)
            views.setViewVisibility(R.id.widget_live_dot, if (isLive) View.VISIBLE else View.GONE)

            val openIntent = Intent(context, MainActivity::class.java).apply {
                flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP
            }
            val flags = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
            } else {
                PendingIntent.FLAG_UPDATE_CURRENT
            }
            val openPending = PendingIntent.getActivity(context, appWidgetId * 10, openIntent, flags)
            views.setOnClickPendingIntent(R.id.widget_root, openPending)

            views.setOnClickPendingIntent(
                R.id.widget_react_fire,
                buildReactionPendingIntent(context, appWidgetId, 1, "🔥", friendSub, friendName, flags)
            )
            views.setOnClickPendingIntent(
                R.id.widget_react_heart,
                buildReactionPendingIntent(context, appWidgetId, 2, "❤️", friendSub, friendName, flags)
            )
            views.setOnClickPendingIntent(
                R.id.widget_react_sparkle,
                buildReactionPendingIntent(context, appWidgetId, 3, "✨", friendSub, friendName, flags)
            )

            if (artUrl.isNotBlank() && artUrl == cachedArtUrl && cachedArtBitmap != null) {
                views.setImageViewBitmap(R.id.widget_art, cachedArtBitmap)
                manager.updateAppWidget(appWidgetId, views)
                return
            }

            manager.updateAppWidget(appWidgetId, views)

            if (artUrl.startsWith("https://") || artUrl.startsWith("http://")) {
                val appCtx = context.applicationContext
                artExecutor.execute {
                    val bmp = downloadAndRoundBitmap(artUrl, 160) ?: return@execute
                    cachedArtUrl = artUrl
                    cachedArtBitmap = bmp
                    try {
                        val m = AppWidgetManager.getInstance(appCtx)
                        val updated = RemoteViews(appCtx.packageName, R.layout.vibes_friend_widget)
                        updated.setImageViewBitmap(R.id.widget_art, bmp)
                        m.partiallyUpdateAppWidget(appWidgetId, updated)
                    } catch (_: Throwable) {}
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
                putExtra(EXTRA_EMOJI, emoji)
                putExtra(EXTRA_FRIEND_SUB, friendSub)
                putExtra(EXTRA_FRIEND_NAME, friendName)
            }
            return PendingIntent.getBroadcast(context, widgetId * 10 + slot, intent, flags)
        }

        private fun downloadAndRoundBitmap(urlStr: String, sizePx: Int): Bitmap? {
            var conn: HttpURLConnection? = null
            var input: InputStream? = null
            return try {
                conn = (URL(urlStr).openConnection() as HttpURLConnection).apply {
                    connectTimeout = 4000
                    readTimeout = 4000
                    instanceFollowRedirects = true
                }
                input = conn.inputStream
                val decoded = BitmapFactory.decodeStream(input) ?: return null
                val scale = maxOf(sizePx.toFloat() / decoded.width, sizePx.toFloat() / decoded.height)
                val sw = (decoded.width * scale).toInt().coerceAtLeast(1)
                val sh = (decoded.height * scale).toInt().coerceAtLeast(1)
                val scaled = Bitmap.createScaledBitmap(decoded, sw, sh, true)
                val xOff = ((sw - sizePx) / 2).coerceAtLeast(0)
                val yOff = ((sh - sizePx) / 2).coerceAtLeast(0)
                val cropped = Bitmap.createBitmap(scaled, xOff, yOff, sizePx.coerceAtMost(scaled.width), sizePx.coerceAtMost(scaled.height))

                val out = Bitmap.createBitmap(sizePx, sizePx, Bitmap.Config.ARGB_8888)
                val canvas = Canvas(out)
                val paint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
                    shader = BitmapShader(cropped, Shader.TileMode.CLAMP, Shader.TileMode.CLAMP)
                }
                val rect = RectF(0f, 0f, sizePx.toFloat(), sizePx.toFloat())
                canvas.drawRoundRect(rect, sizePx * 0.24f, sizePx * 0.24f, paint)
                if (scaled != decoded && scaled != cropped) scaled.recycle()
                if (cropped != out) cropped.recycle()
                decoded.recycle()
                out
            } catch (_: Throwable) {
                null
            } finally {
                try { input?.close() } catch (_: Throwable) {}
                try { conn?.disconnect() } catch (_: Throwable) {}
            }
        }
    }
}
