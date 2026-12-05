package com.vibes.music

import android.app.NotificationManager
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

class JamActionReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent?) {
        val action = intent?.getStringExtra(MediaPlaybackService.EXTRA_JAM_ACTION) ?: return
        val requestId = intent.getStringExtra(MediaPlaybackService.EXTRA_JAM_REQUEST_ID) ?: return
        val notifId = intent.getIntExtra(
            MediaPlaybackService.EXTRA_JAM_NOTIF_ID,
            MediaPlaybackService.jamNotificationIdFor(requestId)
        )

        try {
            val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
            nm?.cancel(notifId)
        } catch (_: Exception) {}

        MediaPlaybackService.untrackJamNotificationId(requestId)
        MainActivity.sendJamAction(action, requestId)
    }
}
