package com.vibes.music

import android.accounts.Account
import android.app.Activity
import android.app.NotificationManager
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.provider.DocumentsContract
import android.provider.Settings
import android.util.Base64
import android.view.WindowManager
import android.webkit.JavascriptInterface
import android.webkit.WebView
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.IntentSenderRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.browser.customtabs.CustomTabsIntent
import androidx.core.app.ActivityCompat
import androidx.core.content.FileProvider
import androidx.core.view.WindowCompat
import java.io.File
import java.io.FileOutputStream
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import androidx.credentials.ClearCredentialStateRequest
import androidx.credentials.CredentialManager
import androidx.credentials.CustomCredential
import androidx.credentials.GetCredentialRequest
import androidx.credentials.exceptions.GetCredentialCancellationException
import androidx.credentials.exceptions.GetCredentialException
import androidx.credentials.exceptions.NoCredentialException
import com.google.android.gms.auth.api.identity.AuthorizationRequest
import com.google.android.gms.auth.api.identity.Identity
import com.google.android.gms.common.api.Scope
import com.google.android.libraries.identity.googleid.GetGoogleIdOption
import com.google.android.libraries.identity.googleid.GoogleIdTokenCredential
import com.google.android.libraries.identity.googleid.GoogleIdTokenParsingException
import java.lang.ref.WeakReference
import java.security.SecureRandom
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import org.json.JSONObject

class MainActivity : TauriActivity() {

    companion object {
        private var activeWebView: WeakReference<WebView>? = null
        @Volatile
        var isActivityForeground: Boolean = false
        private var pendingJamAction: Pair<String, String>? = null
        private var pendingDeepLinkUrl: String? = null
        private var pendingSpotifyCallbackUrl: String? = null

        fun deliverSpotifyOAuthCallback(url: String) {
            val webView = activeWebView?.get()
            if (webView == null) {
                pendingSpotifyCallbackUrl = url
                return
            }
            val quoted = JSONObject.quote(url)
            webView.post {
                webView.evaluateJavascript(
                    "(function(){ if (window.__onSpotifyOAuthCallback) { window.__onSpotifyOAuthCallback($quoted); return 'ok'; } return 'pending'; })()"
                ) { res ->
                    if (res == null || !res.contains("ok")) {
                        pendingSpotifyCallbackUrl = url
                    }
                }
            }
        }

        fun deliverDeepLink(url: String) {
            val webView = activeWebView?.get()
            if (webView == null) {
                pendingDeepLinkUrl = url
                return
            }
            val quoted = JSONObject.quote(url)
            webView.post {
                webView.evaluateJavascript(
                    "(function(){ if (window.__onAndroidDeepLink) { window.__onAndroidDeepLink($quoted); return 'ok'; } return 'pending'; })()"
                ) { res ->
                    if (res == null || !res.contains("ok")) {
                        pendingDeepLinkUrl = url
                    }
                }
            }
        }

        fun deliverWidgetReactionIfAlive(emoji: String, friendSub: String, friendName: String) {
            val webView = activeWebView?.get() ?: return
            val eQ = JSONObject.quote(emoji)
            val sQ = JSONObject.quote(friendSub)
            val nQ = JSONObject.quote(friendName)
            webView.post {
                webView.evaluateJavascript(
                    "window.__onAndroidWidgetReaction && window.__onAndroidWidgetReaction($eQ, $sQ, $nQ);",
                    null
                )
            }
        }

        fun sendMediaCommand(action: String, arg: Double? = null) {
            val webView = activeWebView?.get() ?: return
            webView.post {
                val js = if (arg != null) {
                    "window.__onAndroidMediaAction && window.__onAndroidMediaAction('$action', $arg);"
                } else {
                    "window.__onAndroidMediaAction && window.__onAndroidMediaAction('$action');"
                }
                webView.evaluateJavascript(js, null)
            }
        }

        fun sendJamAction(action: String, requestId: String) {
            val webView = activeWebView?.get()
            if (webView == null) {
                pendingJamAction = action to requestId
                return
            }
            val actQuoted = JSONObject.quote(action)
            val idQuoted = JSONObject.quote(requestId)
            webView.post {
                webView.evaluateJavascript(
                    "(function(){ if (window.__onAndroidJamAction) { window.__onAndroidJamAction($actQuoted, $idQuoted); return 'ok'; } return 'pending'; })()"
                ) { res ->
                    if (res == null || !res.contains("ok")) {
                        pendingJamAction = action to requestId
                    }
                }
            }
        }
    }

    private data class PendingGoogleProfile(
        val idToken: String,
        val email: String,
        val name: String,
        val picture: String
    )

    private val activityScope = CoroutineScope(SupervisorJob() + Dispatchers.Main)
    private val mainHandler = Handler(Looper.getMainLooper())
    private var pendingProfile: PendingGoogleProfile? = null
    private var isTokenRefreshMode = false
    private var customTabInFlight = false
    private var pendingOAuthCallbackUrl: String? = null

    private val authResolutionLauncher =
        registerForActivityResult(ActivityResultContracts.StartIntentSenderForResult()) { result ->
            val refreshMode = isTokenRefreshMode
            isTokenRefreshMode = false
            val profile = pendingProfile
            pendingProfile = null

            if (result.resultCode == Activity.RESULT_OK && result.data != null) {
                try {
                    val authResult = Identity.getAuthorizationClient(this)
                        .getAuthorizationResultFromIntent(result.data)
                    val token = authResult.accessToken
                    if (!token.isNullOrBlank()) {
                        if (refreshMode) {
                            emitTokenRefreshed(token)
                        } else {
                            emitGoogleAuthSuccess(profile, token)
                        }
                        return@registerForActivityResult
                    }
                } catch (t: Throwable) {
                    android.util.Log.w("MainActivity", "getAuthorizationResultFromIntent error", t)
                }
            }

            val errMsg = if (result.resultCode == Activity.RESULT_CANCELED) "cancelled" else "Google Drive authorization failed"
            if (refreshMode) {
                emitTokenRefreshError(errMsg)
            } else {
                emitGoogleAuthError(errMsg)
            }
        }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        handleIncomingOAuthIntent(intent)
        handleIncomingJamIntent(intent)
        handleIncomingDeepLinkIntent(intent)
        setupHighestRefreshRate()
        setupPermanentStatusBar()

        // Modern Android 13+ / Predictive Back & Jetpack OnBackPressedCallback
        try {
            onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
                override fun handleOnBackPressed() {
                    handleBackNavigation()
                }
            })
        } catch (t: Throwable) {
            android.util.Log.w("MainActivity", "onBackPressedDispatcher setup error", t)
        }

        var askedNotificationNow = false
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                if (checkSelfPermission(android.Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
                    askedNotificationNow = true
                    ActivityCompat.requestPermissions(
                        this,
                        arrayOf(android.Manifest.permission.POST_NOTIFICATIONS),
                        1001
                    )
                }
            }
        } catch (t: Throwable) {
            android.util.Log.w("MainActivity", "permission error", t)
        }

        if (!askedNotificationNow) {
            mainHandler.postDelayed({ maybePromptBatteryOptimizationOnFirstLaunch() }, 1600)
        }

        setupNetworkMonitoring()
    }

    override fun onRequestPermissionsResult(
        requestCode: Int,
        permissions: Array<out String>,
        grantResults: IntArray
    ) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        if (requestCode == 1001) {
            emitPermissionStateChanged()
            mainHandler.postDelayed({ maybePromptBatteryOptimizationOnFirstLaunch() }, 500)
        }
    }

    private var networkCallback: ConnectivityManager.NetworkCallback? = null
    @Volatile
    private var lastNetworkHandle: Long = -1L

    private fun setupNetworkMonitoring() {
        try {
            val cm = getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager ?: return
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
                networkCallback = object : ConnectivityManager.NetworkCallback() {
                    override fun onAvailable(network: Network) {
                        val handle = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) network.networkHandle else 0L
                        lastNetworkHandle = handle
                        val webView = activeWebView?.get() ?: return
                        webView.post {
                            webView.evaluateJavascript("window.__onNetworkStateChange && window.__onNetworkStateChange(true);", null)
                        }
                    }

                    override fun onCapabilitiesChanged(network: Network, networkCapabilities: NetworkCapabilities) {
                        val handle = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) network.networkHandle else 0L
                        if (handle != lastNetworkHandle &&
                            networkCapabilities.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
                        ) {
                            lastNetworkHandle = handle
                            val webView = activeWebView?.get() ?: return
                            webView.post {
                                webView.evaluateJavascript("window.__onNetworkStateChange && window.__onNetworkStateChange(true);", null)
                            }
                        }
                    }

                    override fun onLost(network: Network) {
                        val handle = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) network.networkHandle else 0L
                        if (handle == lastNetworkHandle || lastNetworkHandle == -1L) {
                            lastNetworkHandle = -1L
                            val webView = activeWebView?.get() ?: return
                            webView.post {
                                webView.evaluateJavascript("window.__onNetworkStateChange && window.__onNetworkStateChange(false);", null)
                            }
                        }
                    }
                }
                cm.registerDefaultNetworkCallback(networkCallback!!)
            }
        } catch (t: Throwable) {
            android.util.Log.w("MainActivity", "network monitoring setup error", t)
        }
    }

    override fun onWebViewCreate(webView: WebView) {
        super.onWebViewCreate(webView)
        activeWebView = WeakReference(webView)
        try {
            webView.settings.apply {
                mediaPlaybackRequiresUserGesture = false
                domStorageEnabled = true
                databaseEnabled = true
                setSupportZoom(false)
                builtInZoomControls = false
                displayZoomControls = false
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                    offscreenPreRaster = false
                }
                cacheMode = android.webkit.WebSettings.LOAD_DEFAULT
            }
            webView.addJavascriptInterface(AndroidMediaInterface(this), "AndroidMediaNotification")
            webView.addJavascriptInterface(AndroidGoogleAuthInterface(), "AndroidGoogleAuth")
            pendingOAuthCallbackUrl?.let { url ->
                pendingOAuthCallbackUrl = null
                deliverOAuthCallback(url)
            }
            pendingJamAction?.let { (act, reqId) ->
                pendingJamAction = null
                mainHandler.postDelayed({ sendJamAction(act, reqId) }, 350)
            }
            pendingDeepLinkUrl?.let { url ->
                pendingDeepLinkUrl = null
                mainHandler.postDelayed({ deliverDeepLink(url) }, 450)
            }
            pendingSpotifyCallbackUrl?.let { url ->
                pendingSpotifyCallbackUrl = null
                mainHandler.postDelayed({ deliverSpotifyOAuthCallback(url) }, 450)
            }
        } catch (t: Throwable) {
            android.util.Log.w("MainActivity", "onWebViewCreate settings error", t)
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        handleIncomingOAuthIntent(intent)
        handleIncomingJamIntent(intent)
        handleIncomingDeepLinkIntent(intent)
    }

    override fun onResume() {
        super.onResume()
        isActivityForeground = true
        emitPermissionStateChanged()
        setupHighestRefreshRate()
        if (customTabInFlight) {
            mainHandler.postDelayed({
                if (customTabInFlight) {
                    customTabInFlight = false
                    emitGoogleAuthError("cancelled")
                }
            }, 450)
        }
    }

    override fun onPause() {
        super.onPause()
        isActivityForeground = false
        // Pair-match WryActivity.onPause()'s mWebView.onPause() once when audio is active in background
        if (MediaPlaybackService.isPlayingNow || MediaPlaybackService.isForegroundSessionActive) {
            try {
                activeWebView?.get()?.onResume()
            } catch (_: Throwable) {}
        }
    }

    private fun handleBackNavigation() {
        val webView = activeWebView?.get()
        if (webView != null) {
            webView.evaluateJavascript("window.__handleBackNavigation ? window.__handleBackNavigation() : 'unhandled'") { result ->
                val clean = result?.replace("\"", "")?.trim()
                if (clean == "exit" || clean == "unhandled" || clean == null) {
                    moveTaskToBack(true)
                }
            }
        } else {
            moveTaskToBack(true)
        }
    }

    @Suppress("DEPRECATION")
    override fun onBackPressed() {
        handleBackNavigation()
    }

    override fun onDestroy() {
        activityScope.cancel()
        mainHandler.removeCallbacksAndMessages(null)
        super.onDestroy()
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N && networkCallback != null) {
                val cm = getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager
                cm?.unregisterNetworkCallback(networkCallback!!)
            }
        } catch (_: Exception) {}
        if (!MediaPlaybackService.isPlayingNow && !MediaPlaybackService.isForegroundSessionActive) {
            MediaPlaybackService.stopNotification(this)
        }
    }

    override fun onWindowFocusChanged(hasFocus: Boolean) {
        super.onWindowFocusChanged(hasFocus)
        if (hasFocus) {
            setupHighestRefreshRate()
            setupPermanentStatusBar()
        }
    }

    private fun setupHighestRefreshRate() {
        try {
            val currentDisplay = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                display
            } else {
                @Suppress("DEPRECATION")
                windowManager.defaultDisplay
            } ?: return

            val currentMode = currentDisplay.mode ?: return
            val supportedModes = currentDisplay.supportedModes ?: return
            val bestMode = supportedModes
                .filter {
                    it.physicalWidth == currentMode.physicalWidth &&
                    it.physicalHeight == currentMode.physicalHeight
                }
                .maxByOrNull { it.refreshRate }
                ?: return

            val attrs = window.attributes
            if (attrs.preferredDisplayModeId != bestMode.modeId) {
                attrs.preferredDisplayModeId = bestMode.modeId
                attrs.preferredRefreshRate = bestMode.refreshRate
                window.attributes = attrs
            }
        } catch (t: Throwable) {
            android.util.Log.w("MainActivity", "setupHighestRefreshRate error", t)
        }
    }

    private fun setupPermanentStatusBar() {
        try {
            window.decorView.post {
                try {
                    // Ensure window content is positioned immediately below the notification bar
                    WindowCompat.setDecorFitsSystemWindows(window, true)

                    // Permanently show the notification / status bar
                    val controller = WindowCompat.getInsetsController(window, window.decorView)
                    controller?.show(WindowInsetsCompat.Type.statusBars())

                    // Clear fullscreen flag if present
                    @Suppress("DEPRECATION")
                    window.clearFlags(WindowManager.LayoutParams.FLAG_FULLSCREEN)

                    // Solid black notification bar matching the app theme
                    window.statusBarColor = Color.BLACK

                    // Light (white) text and icons on the dark notification bar
                    controller?.isAppearanceLightStatusBars = false

                    // Solid black navigation bar matching the app theme
                    window.navigationBarColor = Color.BLACK
                    controller?.isAppearanceLightNavigationBars = false
                } catch (t: Throwable) {
                    android.util.Log.w("MainActivity", "setupPermanentStatusBar post error", t)
                }
            }
        } catch (t: Throwable) {
            android.util.Log.w("MainActivity", "setupPermanentStatusBar error", t)
        }
    }

    class AndroidMediaInterface(private val context: Context) {
        @JavascriptInterface
        fun updateMetadata(title: String, artist: String, artworkUrl: String, durationSec: Double) {
            MediaPlaybackService.startOrUpdateMetadata(context, title, artist, artworkUrl, durationSec)
        }

        @JavascriptInterface
        fun updatePlaybackState(isPlaying: Boolean, positionSec: Double) {
            MediaPlaybackService.updatePlaybackState(context, isPlaying, positionSec)
        }

        @JavascriptInterface
        fun setTrackLoading(loading: Boolean) {
            MediaPlaybackService.setTrackLoading(context, loading)
        }

        @JavascriptInterface
        fun stopNotification() {
            MediaPlaybackService.stopNotification(context)
        }

        @JavascriptInterface
        fun showJamRequestNotification(requestId: String, fromName: String, fromPicture: String, songTitle: String) {
            MediaPlaybackService.showJamRequestNotification(context, requestId, fromName, fromPicture, songTitle, isInvite = false)
        }

        @JavascriptInterface
        fun showJamInviteNotification(requestId: String, fromName: String, fromPicture: String, songTitle: String) {
            MediaPlaybackService.showJamRequestNotification(context, requestId, fromName, fromPicture, songTitle, isInvite = true)
        }

        @JavascriptInterface
        fun dismissJamRequestNotification(requestId: String) {
            MediaPlaybackService.dismissJamRequestNotification(context, requestId)
        }

        @JavascriptInterface
        fun consumePendingJamAction(): String {
            val pending = pendingJamAction ?: return ""
            pendingJamAction = null
            return JSONObject().apply {
                put("action", pending.first)
                put("requestId", pending.second)
            }.toString()
        }

        @JavascriptInterface
        fun isAppInForeground(): Boolean = isActivityForeground

        @JavascriptInterface
        fun getBackgroundPermissionStatus(): String {
            return (context as? MainActivity)?.buildBackgroundPermissionStatusJson() ?: "{}"
        }

        @JavascriptInterface
        fun requestAllBackgroundPermissions() {
            (context as? MainActivity)?.runOnUiThread {
                (context as? MainActivity)?.requestAllBackgroundPermissionsFlow()
            }
        }

        @JavascriptInterface
        fun openOemBackgroundSettings() {
            (context as? MainActivity)?.runOnUiThread {
                (context as? MainActivity)?.openOemBackgroundSettingsScreen()
            }
        }

        @JavascriptInterface
        fun openOfflineStorageFolder(): Boolean {
            return (context as? MainActivity)?.openOfflineStorageFolderOnDevice() ?: false
        }

        @JavascriptInterface
        fun moveAppToBack() {
            (context as? Activity)?.runOnUiThread {
                (context as? Activity)?.moveTaskToBack(true)
            }
        }

        @JavascriptInterface
        fun shareImageBase64(base64Png: String, title: String): Boolean {
            return try {
                val bytes = Base64.decode(base64Png, Base64.DEFAULT)
                val dir = File(context.cacheDir, "shared_cards").apply { mkdirs() }
                val cutoff = System.currentTimeMillis() - 3_600_000L
                dir.listFiles()?.forEach { f ->
                    if (f.lastModified() < cutoff) f.delete()
                }
                val file = File(dir, "vibes_${System.currentTimeMillis()}.png")
                FileOutputStream(file).use { out ->
                    out.write(bytes)
                    out.flush()
                }
                val uri = FileProvider.getUriForFile(
                    context,
                    "${context.packageName}.fileprovider",
                    file
                )
                val shareIntent = Intent(Intent.ACTION_SEND).apply {
                    type = "image/png"
                    putExtra(Intent.EXTRA_STREAM, uri)
                    putExtra(Intent.EXTRA_TEXT, title)
                    addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                }
                val chooser = Intent.createChooser(shareIntent, title.ifBlank { "Share Vibes Card" }).apply {
                    addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                }
                context.startActivity(chooser)
                true
            } catch (t: Throwable) {
                android.util.Log.w("MainActivity", "shareImageBase64 error", t)
                false
            }
        }

        @JavascriptInterface
        fun updateWidgetState(json: String) {
            try {
                val prefs = context.getSharedPreferences(VibesFriendWidget.PREFS_NAME, Context.MODE_PRIVATE)
                prefs.edit().putString(VibesFriendWidget.KEY_STATE_JSON, json).apply()
                VibesFriendWidget.refreshAll(context.applicationContext)
            } catch (t: Throwable) {
                android.util.Log.w("MainActivity", "updateWidgetState error", t)
            }
        }

        @JavascriptInterface
        fun consumePendingDeepLink(): String {
            val pending = pendingDeepLinkUrl ?: return ""
            pendingDeepLinkUrl = null
            return pending
        }

        @JavascriptInterface
        fun consumePendingWidgetReaction(): String {
            val prefs = context.getSharedPreferences(VibesFriendWidget.PREFS_NAME, Context.MODE_PRIVATE)
            val raw = prefs.getString(VibesFriendWidget.KEY_PENDING_REACTION, "") ?: ""
            if (raw.isNotBlank()) {
                prefs.edit().remove(VibesFriendWidget.KEY_PENDING_REACTION).apply()
            }
            return raw
        }

        @JavascriptInterface
        fun openExternalUrl(url: String) {
            (context as? MainActivity)?.runOnUiThread {
                try {
                    val customTabs = CustomTabsIntent.Builder().setShowTitle(true).build()
                    customTabs.launchUrl(context, Uri.parse(url))
                } catch (_: Throwable) {
                    try {
                        context.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url)).apply {
                            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                        })
                    } catch (_: Throwable) {}
                }
            }
        }
    }

    private fun handleIncomingDeepLinkIntent(incoming: Intent?) {
        val data = incoming?.data ?: return
        if (data.scheme?.equals("vibes", ignoreCase = true) == true) {
            val host = data.host ?: ""
            if (host.equals("jam", ignoreCase = true)) {
                val url = data.toString()
                incoming.data = null
                deliverDeepLink(url)
            } else if (host.equals("spotify-callback", ignoreCase = true)) {
                val url = data.toString()
                incoming.data = null
                deliverSpotifyOAuthCallback(url)
            }
        }
    }

    private fun handleIncomingJamIntent(incoming: Intent?) {
        val action = incoming?.getStringExtra(MediaPlaybackService.EXTRA_JAM_ACTION) ?: return
        val requestId = incoming.getStringExtra(MediaPlaybackService.EXTRA_JAM_REQUEST_ID) ?: return
        val notifId = incoming.getIntExtra(
            MediaPlaybackService.EXTRA_JAM_NOTIF_ID,
            MediaPlaybackService.jamNotificationIdFor(requestId)
        )
        incoming.removeExtra(MediaPlaybackService.EXTRA_JAM_ACTION)
        incoming.removeExtra(MediaPlaybackService.EXTRA_JAM_REQUEST_ID)

        try {
            val nm = getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
            nm?.cancel(notifId)
        } catch (_: Exception) {}
        MediaPlaybackService.untrackJamNotificationId(requestId)
        sendJamAction(action, requestId)
    }

    private fun isNotificationsGranted(): Boolean {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            if (checkSelfPermission(android.Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
                return false
            }
        }
        val nm = getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return true
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) nm.areNotificationsEnabled() else true
    }

    private fun isIgnoringBatteryOptimizations(): Boolean {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.M) return true
        return try {
            val pm = getSystemService(Context.POWER_SERVICE) as? PowerManager
            pm?.isIgnoringBatteryOptimizations(packageName) == true
        } catch (_: Throwable) {
            true
        }
    }

    private fun needsOemAutostartHint(): Boolean {
        val m = (Build.MANUFACTURER ?: "").lowercase()
        return listOf(
            "xiaomi", "redmi", "poco", "oppo", "realme", "oneplus",
            "vivo", "iqoo", "huawei", "honor", "samsung", "meizu", "tecno", "infinix"
        ).any { m.contains(it) }
    }

    private fun buildBackgroundPermissionStatusJson(): String {
        return JSONObject().apply {
            put("isAndroid", true)
            put("notificationsGranted", isNotificationsGranted())
            put("batteryUnrestricted", isIgnoringBatteryOptimizations())
            put("manufacturer", Build.MANUFACTURER ?: "Android")
            put("needsOemAutostartHint", needsOemAutostartHint())
        }.toString()
    }

    private fun emitPermissionStateChanged() {
        val json = buildBackgroundPermissionStatusJson()
        evalWebViewJs("window.__onAndroidPermissionChange && window.__onAndroidPermissionChange($json);")
    }

    private fun maybePromptBatteryOptimizationOnFirstLaunch() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.M) return
        if (isIgnoringBatteryOptimizations()) return
        val prefs = getSharedPreferences("vibes_bg_prefs", Context.MODE_PRIVATE)
        if (prefs.getBoolean("asked_battery_opt_v1", false)) return
        prefs.edit().putBoolean("asked_battery_opt_v1", true).apply()
        requestBatteryExemptionDialog()
    }

    private fun requestBatteryExemptionDialog() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.M) return
        try {
            val intent = Intent(
                Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS,
                Uri.parse("package:$packageName")
            )
            startActivity(intent)
        } catch (_: Throwable) {
            try {
                startActivity(Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS))
            } catch (_: Throwable) {
                openAppDetailsSettings()
            }
        }
    }

    private fun requestAllBackgroundPermissionsFlow() {
        var requestedRuntime = false
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            if (checkSelfPermission(android.Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
                requestedRuntime = true
                ActivityCompat.requestPermissions(
                    this,
                    arrayOf(android.Manifest.permission.POST_NOTIFICATIONS),
                    1001
                )
            }
        }
        if (!requestedRuntime) {
            if (!isNotificationsGranted()) {
                try {
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                        startActivity(
                            Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS)
                                .putExtra(Settings.EXTRA_APP_PACKAGE, packageName)
                        )
                        return
                    }
                } catch (_: Throwable) {}
            }
            if (!isIgnoringBatteryOptimizations()) {
                requestBatteryExemptionDialog()
            } else {
                openOemBackgroundSettingsScreen()
            }
        }
        emitPermissionStateChanged()
    }

    private fun openAppDetailsSettings() {
        try {
            startActivity(
                Intent(
                    Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                    Uri.parse("package:$packageName")
                )
            )
        } catch (_: Throwable) {}
    }

    private fun openOemBackgroundSettingsScreen() {
        val candidates = listOf(
            // Xiaomi / Redmi / Poco (MIUI & HyperOS)
            Intent().setComponent(ComponentName("com.miui.securitycenter", "com.miui.permcenter.autostart.AutoStartManagementActivity")),
            Intent("miui.intent.action.OP_AUTO_START").addCategory(Intent.CATEGORY_DEFAULT),
            // OnePlus / Oppo / Realme (ColorOS & OxygenOS)
            Intent().setComponent(ComponentName("com.oplus.safecenter", "com.oplus.safecenter.permission.startup.StartupAppListActivity")),
            Intent().setComponent(ComponentName("com.coloros.safecenter", "com.coloros.safecenter.permission.startup.StartupAppListActivity")),
            Intent().setComponent(ComponentName("com.coloros.safecenter", "com.coloros.safecenter.startupapp.StartupAppListActivity")),
            Intent().setComponent(ComponentName("com.oppo.safe", "com.oppo.safe.permission.startup.StartupAppListActivity")),
            // Vivo / iQOO
            Intent().setComponent(ComponentName("com.iqoo.secure", "com.iqoo.secure.ui.phoneoptimize.AddWhiteListActivity")),
            Intent().setComponent(ComponentName("com.iqoo.secure", "com.iqoo.secure.ui.phoneoptimize.BgStartUpManager")),
            Intent().setComponent(ComponentName("com.vivo.permissionmanager", "com.vivo.permissionmanager.activity.BgStartUpManagerActivity")),
            // Samsung OneUI Device Care / Battery
            Intent().setComponent(ComponentName("com.samsung.android.lool", "com.samsung.android.sm.battery.ui.BatteryActivity")),
            Intent().setComponent(ComponentName("com.samsung.android.sm", "com.samsung.android.sm.battery.ui.BatteryActivity")),
            // Huawei / Honor
            Intent().setComponent(ComponentName("com.huawei.systemmanager", "com.huawei.systemmanager.startupmgr.ui.StartupNormalAppListActivity")),
            Intent().setComponent(ComponentName("com.huawei.systemmanager", "com.huawei.systemmanager.optimize.process.ProtectActivity")),
            // Asus / Letv / Meizu / Transsion
            Intent().setComponent(ComponentName("com.asus.mobilemanager", "com.asus.mobilemanager.entry.FunctionActivity")),
            Intent().setComponent(ComponentName("com.transsion.phonemanager", "com.itel.autobootmanager.activity.AutoBootMgrActivity"))
        )

        for (candidate in candidates) {
            try {
                candidate.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                startActivity(candidate)
                return
            } catch (_: Throwable) {
                // Try next OEM screen
            }
        }
        openAppDetailsSettings()
    }

    private fun openOfflineStorageFolderOnDevice(): Boolean {
        try {
            java.io.File(filesDir, "cache").mkdirs()
        } catch (_: Throwable) {}

        val rootUri = DocumentsContract.buildRootUri(
            VibesDocumentsProvider.AUTHORITY,
            VibesDocumentsProvider.ROOT_ID
        )
        val docUri = DocumentsContract.buildDocumentUri(
            VibesDocumentsProvider.AUTHORITY,
            VibesDocumentsProvider.DOC_ID_ROOT
        )

        val intents = listOf(
            Intent(Intent.ACTION_VIEW).apply {
                setDataAndType(rootUri, DocumentsContract.Root.MIME_TYPE_ITEM)
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_GRANT_READ_URI_PERMISSION)
            },
            Intent(Intent.ACTION_VIEW).apply {
                setDataAndType(docUri, DocumentsContract.Document.MIME_TYPE_DIR)
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_GRANT_READ_URI_PERMISSION)
            },
            Intent(Intent.ACTION_VIEW).apply {
                setPackage("com.google.android.documentsui")
                setDataAndType(rootUri, DocumentsContract.Root.MIME_TYPE_ITEM)
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_GRANT_READ_URI_PERMISSION)
            },
            Intent(Intent.ACTION_VIEW).apply {
                setPackage("com.android.documentsui")
                setDataAndType(rootUri, DocumentsContract.Root.MIME_TYPE_ITEM)
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_GRANT_READ_URI_PERMISSION)
            },
            Intent(Intent.ACTION_VIEW).apply {
                setPackage("com.google.android.documentsui")
                setDataAndType(docUri, DocumentsContract.Document.MIME_TYPE_DIR)
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_GRANT_READ_URI_PERMISSION)
            },
            Intent(Intent.ACTION_VIEW).apply {
                setPackage("com.android.documentsui")
                setDataAndType(docUri, DocumentsContract.Document.MIME_TYPE_DIR)
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_GRANT_READ_URI_PERMISSION)
            }
        )

        for (candidate in intents) {
            try {
                startActivity(candidate)
                return true
            } catch (_: Throwable) {
                // Try next DocumentsUI viewer
            }
        }
        return false
    }

    private fun handleIncomingOAuthIntent(incoming: Intent?) {
        val uriStr = incoming?.dataString ?: return
        if (uriStr.startsWith("com.googleusercontent.apps.") || uriStr.contains("/oauth2redirect")) {
            customTabInFlight = false
            deliverOAuthCallback(uriStr)
        }
    }

    private fun evalWebViewJs(js: String) {
        val webView = activeWebView?.get() ?: return
        webView.post {
            webView.evaluateJavascript(js, null)
        }
    }

    private fun deliverOAuthCallback(callbackUrl: String) {
        val webView = activeWebView?.get()
        if (webView == null) {
            pendingOAuthCallbackUrl = callbackUrl
            return
        }
        val quoted = JSONObject.quote(callbackUrl)
        evalWebViewJs("window.__onAndroidGoogleOAuthCallback && window.__onAndroidGoogleOAuthCallback($quoted);")
    }

    private fun emitGoogleAuthSuccess(profile: PendingGoogleProfile?, accessToken: String) {
        val payload = JSONObject().apply {
            put("idToken", profile?.idToken.orEmpty())
            put("accessToken", accessToken)
            put("email", profile?.email.orEmpty())
            put("name", profile?.name.orEmpty())
            put("picture", profile?.picture.orEmpty())
        }.toString()
        evalWebViewJs("window.__onAndroidGoogleAuthSuccess && window.__onAndroidGoogleAuthSuccess($payload);")
    }

    private fun emitGoogleAuthError(message: String) {
        val quoted = JSONObject.quote(message)
        evalWebViewJs("window.__onAndroidGoogleAuthError && window.__onAndroidGoogleAuthError($quoted);")
    }

    private fun emitTokenRefreshed(accessToken: String) {
        val quoted = JSONObject.quote(accessToken)
        evalWebViewJs("window.__onAndroidGoogleTokenRefreshed && window.__onAndroidGoogleTokenRefreshed($quoted);")
    }

    private fun emitTokenRefreshError(message: String) {
        val quoted = JSONObject.quote(message)
        evalWebViewJs("window.__onAndroidGoogleTokenRefreshError && window.__onAndroidGoogleTokenRefreshError($quoted);")
    }

    private fun generateNonce(): String {
        val bytes = ByteArray(24)
        SecureRandom().nextBytes(bytes)
        return Base64.encodeToString(bytes, Base64.URL_SAFE or Base64.NO_WRAP or Base64.NO_PADDING)
    }

    private suspend fun requestGoogleIdCredential(
        credentialManager: CredentialManager,
        webClientId: String,
        authorizedOnly: Boolean,
        autoSelect: Boolean
    ): GoogleIdTokenCredential {
        val option = GetGoogleIdOption.Builder()
            .setFilterByAuthorizedAccounts(authorizedOnly)
            .setServerClientId(webClientId)
            .setAutoSelectEnabled(autoSelect)
            .setNonce(generateNonce())
            .build()

        val request = GetCredentialRequest.Builder()
            .addCredentialOption(option)
            .build()

        val response = credentialManager.getCredential(
            context = this@MainActivity,
            request = request
        )
        val credential = response.credential
        if (credential is CustomCredential &&
            credential.type == GoogleIdTokenCredential.TYPE_GOOGLE_ID_TOKEN_CREDENTIAL
        ) {
            return GoogleIdTokenCredential.createFrom(credential.data)
        }
        throw IllegalStateException("Unexpected credential type: ${credential.type}")
    }

    private fun requestDriveAuthorization(
        email: String,
        allowResolutionUi: Boolean,
        isRefresh: Boolean
    ) {
        val scopes = listOf(
            Scope("openid"),
            Scope("email"),
            Scope("profile"),
            Scope("https://www.googleapis.com/auth/drive.appdata"),
            Scope("https://www.googleapis.com/auth/youtube.readonly")
        )
        val builder = AuthorizationRequest.builder().setRequestedScopes(scopes)
        if (email.isNotBlank()) {
            builder.setAccount(Account(email, "com.google"))
        }

        Identity.getAuthorizationClient(this)
            .authorize(builder.build())
            .addOnSuccessListener { authResult ->
                if (authResult.hasResolution()) {
                    val intentSender = authResult.pendingIntent?.intentSender
                    if (allowResolutionUi && intentSender != null) {
                        isTokenRefreshMode = isRefresh
                        authResolutionLauncher.launch(IntentSenderRequest.Builder(intentSender).build())
                    } else if (isRefresh) {
                        pendingProfile = null
                        emitTokenRefreshError("NEEDS_REAUTH")
                    } else {
                        pendingProfile = null
                        emitGoogleAuthError("Google Drive permission required")
                    }
                    return@addOnSuccessListener
                }

                val token = authResult.accessToken
                if (token.isNullOrBlank()) {
                    pendingProfile = null
                    if (isRefresh) {
                        emitTokenRefreshError("Empty Drive access token")
                    } else {
                        emitGoogleAuthError("Failed to obtain Google Drive access token")
                    }
                    return@addOnSuccessListener
                }

                if (isRefresh) {
                    emitTokenRefreshed(token)
                } else {
                    val prof = pendingProfile
                    pendingProfile = null
                    emitGoogleAuthSuccess(prof, token)
                }
            }
            .addOnFailureListener { ex ->
                pendingProfile = null
                val msg = ex.localizedMessage ?: "Google Drive authorization failed"
                if (isRefresh) {
                    emitTokenRefreshError(msg)
                } else {
                    emitGoogleAuthError(msg)
                }
            }
    }

    private fun launchCustomTabOAuth(authUrl: String) {
        try {
            customTabInFlight = true
            val customTabs = CustomTabsIntent.Builder()
                .setShowTitle(true)
                .build()
            customTabs.launchUrl(this, Uri.parse(authUrl))
        } catch (t: Throwable) {
            customTabInFlight = false
            try {
                startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(authUrl)))
                customTabInFlight = true
            } catch (e2: Throwable) {
                emitGoogleAuthError(e2.localizedMessage ?: "Unable to open browser for Google sign-in")
            }
        }
    }

    inner class AndroidGoogleAuthInterface {
        @JavascriptInterface
        fun signIn(webClientId: String, fallbackAuthUrl: String) {
            activityScope.launch {
                customTabInFlight = false
                isTokenRefreshMode = false
                pendingProfile = null

                if (webClientId.isBlank()) {
                    if (fallbackAuthUrl.isNotBlank()) {
                        launchCustomTabOAuth(fallbackAuthUrl)
                    } else {
                        emitGoogleAuthError("Google OAuth Client ID is not configured")
                    }
                    return@launch
                }

                val credentialManager = CredentialManager.create(this@MainActivity)
                try {
                    credentialManager.clearCredentialState(
                        androidx.credentials.ClearCredentialStateRequest()
                    )
                } catch (_: Throwable) {
                    // Ignore if no active credential state is stored
                }
                val cred = try {
                    requestGoogleIdCredential(
                        credentialManager = credentialManager,
                        webClientId = webClientId,
                        authorizedOnly = false,
                        autoSelect = false
                    )
                } catch (_: GetCredentialCancellationException) {
                    emitGoogleAuthError("cancelled")
                    return@launch
                } catch (e: GetCredentialException) {
                    android.util.Log.w("MainActivity", "CredentialManager failed, checking browser fallback", e)
                    if (fallbackAuthUrl.isNotBlank()) {
                        launchCustomTabOAuth(fallbackAuthUrl)
                    } else {
                        emitGoogleAuthError(e.errorMessage?.toString() ?: "Google sign-in unavailable on this device")
                    }
                    return@launch
                } catch (e: GoogleIdTokenParsingException) {
                    emitGoogleAuthError(e.localizedMessage ?: "Failed parsing Google ID credential")
                    return@launch
                } catch (t: Throwable) {
                    android.util.Log.w("MainActivity", "Unexpected Google sign-in error", t)
                    if (fallbackAuthUrl.isNotBlank()) {
                        launchCustomTabOAuth(fallbackAuthUrl)
                    } else {
                        emitGoogleAuthError(t.localizedMessage ?: "Google sign-in failed")
                    }
                    return@launch
                }

                pendingProfile = PendingGoogleProfile(
                    idToken = cred.idToken,
                    email = cred.id,
                    name = cred.displayName ?: "",
                    picture = cred.profilePictureUri?.toString() ?: ""
                )
                requestDriveAuthorization(
                    email = cred.id,
                    allowResolutionUi = true,
                    isRefresh = false
                )
            }
        }

        @JavascriptInterface
        fun refreshAccessToken(email: String, allowUi: Boolean) {
            runOnUiThread {
                requestDriveAuthorization(
                    email = email,
                    allowResolutionUi = allowUi,
                    isRefresh = true
                )
            }
        }

        @JavascriptInterface
        fun signOut() {
            activityScope.launch {
                try {
                    CredentialManager.create(this@MainActivity)
                        .clearCredentialState(ClearCredentialStateRequest())
                } catch (t: Throwable) {
                    android.util.Log.w("MainActivity", "clearCredentialState error", t)
                }
            }
        }
    }
}
