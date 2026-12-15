import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { isAndroid, isIOS } from './platform';
import { navigationStore } from './navigationStore.svelte';
import { likedStore } from './likedStore.svelte';
import { playlistStore } from './playlistStore.svelte';
import { artistStore } from './artistStore.svelte';
import { tasteProfile } from './recommendation/tasteProfile.svelte';
import type { GoogleAuthProof, GoogleAuthStatus, MobileOAuthPrep, SyncMergeOutcome } from './types';

interface AndroidAuthSuccessPayload {
  idToken: string;
  accessToken: string;
  email: string;
  name: string;
  picture: string;
}

interface AndroidGoogleAuthBridge {
  signIn(webClientId: string, fallbackAuthUrl: string): void;
  refreshAccessToken(email: string, allowUi: boolean): void;
  signOut(): void;
}

const DEFAULT_STATUS: GoogleAuthStatus = {
  signed_in: false,
  user: null,
  auth_provider: null,
  last_synced_at: null,
  is_configured: true,
  needs_reauth: false
};

function hasTauri(): boolean {
  return typeof window !== 'undefined' && Boolean((window as any).__TAURI_INTERNALS__);
}

function getAndroidBridge(): AndroidGoogleAuthBridge | null {
  if (typeof window === 'undefined') return null;
  return ((window as any).AndroidGoogleAuth as AndroidGoogleAuthBridge | undefined) ?? null;
}

function isCancelMessage(msg: string): boolean {
  const lower = msg.toLowerCase();
  return (
    lower.includes('cancelled') ||
    lower.includes('canceled') ||
    lower.includes('user_cancelled') ||
    lower.includes('access_denied')
  );
}

class GoogleAuthStore {
  status = $state<GoogleAuthStatus>({ ...DEFAULT_STATUS });
  isStatusResolved = $state<boolean>(!hasTauri());
  isSigningIn = $state<boolean>(false);
  isSyncing = $state<boolean>(false);
  isImportingYouTube = $state<boolean>(false);
  youtubeImportMessage = $state<string>('');
  youtubeNeedsReauth = $state<boolean>(false);
  lastError = $state<string | null>(null);

  private initialized = false;
  private syncTimer: ReturnType<typeof setTimeout> | null = null;
  private unlistenAuth: UnlistenFn | null = null;

  init() {
    if (this.initialized || typeof window === 'undefined') return;
    this.initialized = true;

    window.addEventListener('vibes:library-changed', () => {
      if (this.status.signed_in && !this.status.needs_reauth) {
        this.scheduleSync(2500);
      }
    });

    window.addEventListener('vibes:network-online', () => {
      if (this.status.signed_in && !this.status.needs_reauth) {
        void this.syncNow(true);
      }
    });

    document.addEventListener('visibilitychange', () => {
      if (
        document.visibilityState === 'visible' &&
        this.status.signed_in &&
        !this.status.needs_reauth &&
        navigator.onLine
      ) {
        const now = Math.floor(Date.now() / 1000);
        const last = this.status.last_synced_at ?? 0;
        if (now - last > 120) {
          void this.syncNow(true);
        }
      }
    });

    if (!hasTauri()) return;

    void listen<GoogleAuthStatus>('google-auth-updated', (event) => {
      if (event.payload) {
        this.status = event.payload;
      }
    }).then((unlisten) => {
      this.unlistenAuth = unlisten;
    });

    void this.refreshStatus().then(() => {
      if (this.status.signed_in && !this.status.needs_reauth && navigator.onLine) {
        setTimeout(() => {
          void this.syncNow(true);
        }, 1200);
      }
    });
  }

  destroy() {
    if (this.syncTimer) {
      clearTimeout(this.syncTimer);
      this.syncTimer = null;
    }
    this.unlistenAuth?.();
    this.unlistenAuth = null;
  }

  async refreshStatus(): Promise<GoogleAuthStatus> {
    if (!hasTauri()) {
      this.isStatusResolved = true;
      return this.status;
    }
    try {
      this.status = await invoke<GoogleAuthStatus>('get_google_auth_status');
    } catch (e) {
      console.error('[GoogleAuth] Failed to read status:', e);
    } finally {
      this.isStatusResolved = true;
    }
    return this.status;
  }

  async signIn(): Promise<boolean> {
    if (!hasTauri() || this.isSigningIn) return false;

    this.isSigningIn = true;
    this.lastError = null;

    try {
      let nextStatus: GoogleAuthStatus;

      if (isAndroid()) {
        nextStatus = await this.signInAndroid();
      } else if (isIOS()) {
        nextStatus = await this.signInIOS();
      } else {
        nextStatus = await invoke<GoogleAuthStatus>('google_sign_in_desktop');
      }

      this.status = nextStatus;
      this.isSigningIn = false;

      if (nextStatus.signed_in) {
        const label = nextStatus.user?.name || nextStatus.user?.email || 'Google';
        navigationStore.showToastNotification(`Signed in as ${label}`, 1800, 'accent');
        void this.syncNow(true).then(() => {
          void this.importYouTubePlaylists(true, false);
        });
        return true;
      }
      return false;
    } catch (e: any) {
      this.isSigningIn = false;
      const msg = typeof e === 'string' ? e : e?.message || 'Sign-in failed';
      if (isCancelMessage(msg)) {
        return false;
      }
      console.error('[GoogleAuth] Sign-in error:', e);
      this.lastError = msg;
      navigationStore.showToastNotification('Sign-in failed', 1800, 'error');
      return false;
    }
  }

  private async signInAndroid(): Promise<GoogleAuthStatus> {
    const prep = await invoke<MobileOAuthPrep>('google_prepare_mobile_oauth', {
      platform: 'android'
    });
    if (!prep.is_configured) {
      throw new Error('Add OAuth Client IDs in src-tauri/google-oauth.json to enable Google login.');
    }

    const bridge = getAndroidBridge();
    if (!bridge) {
      throw new Error('Android Google Sign-In bridge is unavailable.');
    }

    const result = await new Promise<
      | { kind: 'native'; payload: AndroidAuthSuccessPayload }
      | { kind: 'callback'; url: string }
    >((resolve, reject) => {
      const w = window as any;
      const timeout = setTimeout(() => {
        cleanup();
        reject(new Error('Google sign-in timed out'));
      }, 180_000);

      const cleanup = () => {
        clearTimeout(timeout);
        delete w.__onAndroidGoogleAuthSuccess;
        delete w.__onAndroidGoogleAuthError;
        delete w.__onAndroidGoogleOAuthCallback;
      };

      w.__onAndroidGoogleAuthSuccess = (payload: AndroidAuthSuccessPayload) => {
        cleanup();
        resolve({ kind: 'native', payload });
      };

      w.__onAndroidGoogleAuthError = (err: string) => {
        cleanup();
        reject(new Error(err || 'cancelled'));
      };

      w.__onAndroidGoogleOAuthCallback = (callbackUrl: string) => {
        cleanup();
        resolve({ kind: 'callback', url: callbackUrl });
      };

      bridge.signIn(prep.web_client_id || '', prep.auth_url || '');
    });

    if (result.kind === 'callback') {
      return await invoke<GoogleAuthStatus>('google_complete_mobile_oauth', {
        callbackUrl: result.url
      });
    }

    return await invoke<GoogleAuthStatus>('google_save_android_native_auth', {
      idToken: result.payload.idToken || '',
      accessToken: result.payload.accessToken || '',
      expiresInSecs: 3300,
      email: result.payload.email || '',
      name: result.payload.name || '',
      picture: result.payload.picture || ''
    });
  }

  private async signInIOS(): Promise<GoogleAuthStatus> {
    const prep = await invoke<MobileOAuthPrep>('google_prepare_mobile_oauth', {
      platform: 'ios'
    });
    if (!prep.is_configured || !prep.auth_url || !prep.callback_scheme) {
      throw new Error('Add ios_client_id in src-tauri/google-oauth.json to enable iOS sign-in.');
    }

    const callbackUrl = await invoke<string>('plugin:auth-session|start', {
      authUrl: prep.auth_url,
      callbackUrlScheme: prep.callback_scheme
    });

    return await invoke<GoogleAuthStatus>('google_complete_mobile_oauth', { callbackUrl });
  }

  private async refreshAndroidNativeToken(allowUi: boolean): Promise<string> {
    const bridge = getAndroidBridge();
    if (!bridge) {
      throw new Error('Android auth bridge unavailable');
    }

    const email = this.status.user?.email || '';
    return await new Promise<string>((resolve, reject) => {
      const w = window as any;
      const timeout = setTimeout(() => {
        cleanup();
        reject(new Error('Token refresh timed out'));
      }, 60_000);

      const cleanup = () => {
        clearTimeout(timeout);
        delete w.__onAndroidGoogleTokenRefreshed;
        delete w.__onAndroidGoogleTokenRefreshError;
      };

      w.__onAndroidGoogleTokenRefreshed = (token: string) => {
        cleanup();
        resolve(token);
      };

      w.__onAndroidGoogleTokenRefreshError = (err: string) => {
        cleanup();
        reject(new Error(err || 'NEEDS_REAUTH'));
      };

      bridge.refreshAccessToken(email, allowUi);
    });
  }

  scheduleSync(delayMs = 2500) {
    if (!this.status.signed_in || this.status.needs_reauth) return;
    if (this.syncTimer) {
      clearTimeout(this.syncTimer);
    }
    this.syncTimer = setTimeout(() => {
      this.syncTimer = null;
      if (this.status.signed_in && navigator.onLine) {
        void this.syncNow(true);
      }
    }, delayMs);
  }

  async syncNow(silent = false): Promise<boolean> {
    if (!hasTauri() || !this.status.signed_in || this.isSyncing) return false;
    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      if (!silent) {
        navigationStore.showToastNotification('Offline — sync queued', 1500, 'neutral');
      }
      return false;
    }

    this.isSyncing = true;
    this.lastError = null;

    const invokeSync = async () =>
      await invoke<SyncMergeOutcome>('google_sync_now', {
        tasteProfile: tasteProfile.exportSnapshot()
      });

    try {
      let outcome: SyncMergeOutcome;
      try {
        outcome = await invokeSync();
      } catch (err: any) {
        const msg = typeof err === 'string' ? err : err?.message || '';
        if (msg.includes('NEEDS_ANDROID_SILENT_REFRESH')) {
          const freshToken = await this.refreshAndroidNativeToken(!silent);
          this.status = await invoke<GoogleAuthStatus>('google_update_access_token', {
            accessToken: freshToken,
            expiresInSecs: 3300
          });
          outcome = await invokeSync();
        } else {
          throw err;
        }
      }

      if (outcome.changed_local) {
        likedStore.songs = outcome.liked_songs;
        playlistStore.playlists = outcome.playlists;
        if (outcome.pinned_artists) {
          artistStore.pinnedArtists = outcome.pinned_artists;
        }
        tasteProfile.applyMergedSnapshot(outcome.taste_profile_json);
      }

      await this.refreshStatus();
      if (!silent) {
        navigationStore.showToastNotification('Library synced', 1400, 'accent');
      }
      return true;
    } catch (e: any) {
      const msg = typeof e === 'string' ? e : e?.message || 'Sync failed';
      console.error('[GoogleAuth] Sync failed:', e);
      if (msg.includes('NEEDS_REAUTH')) {
        this.status = { ...this.status, needs_reauth: true };
      }
      this.lastError = isCancelMessage(msg) ? null : msg;
      if (!silent && !isCancelMessage(msg)) {
        navigationStore.showToastNotification('Sync failed', 1600, 'error');
      }
      return false;
    } finally {
      this.isSyncing = false;
    }
  }

  async importYouTubePlaylists(respectDeletes = false, silent = false) {
    if (!hasTauri() || !this.status.signed_in || this.isImportingYouTube) return null;
    if (typeof navigator !== 'undefined' && !navigator.onLine) return null;
    // Conserve YouTube Data API v3 daily quota on automatic logins (manual Sync bypasses cooldown)
    if (respectDeletes && typeof window !== 'undefined') {
      try {
        const lastAuto = Number(localStorage.getItem('vibes_yt_auto_import_ts_v1') || '0');
        if (Number.isFinite(lastAuto) && Date.now() - lastAuto < 6 * 60 * 60 * 1000) {
          return null;
        }
      } catch {
        // ignore storage errors
      }
    }
    this.isImportingYouTube = true;
    try {
      const res = await invoke<{
        ok: boolean;
        imported_count: number;
        updated_count: number;
        track_count: number;
        needs_reauth: boolean;
        message: string;
        playlists: any[];
      }>('import_youtube_account_playlists', { respectDeletes });
      this.youtubeNeedsReauth = Boolean(res.needs_reauth);
      this.youtubeImportMessage = res.message || '';
      if (Array.isArray(res.playlists)) {
        playlistStore.playlists = res.playlists;
      }
      if (res.ok) {
        if (typeof window !== 'undefined') {
          try {
            localStorage.setItem('vibes_yt_auto_import_ts_v1', String(Date.now()));
          } catch {
            // ignore
          }
        }
        if (res.imported_count > 0 || res.updated_count > 0) {
          window.dispatchEvent(new CustomEvent('vibes:library-changed'));
        }
        if (!silent && (res.imported_count > 0 || !respectDeletes)) {
          navigationStore.showToastNotification(res.message, 2200, 'accent');
        }
      } else if (!silent) {
        navigationStore.showToastNotification(res.message, 2400, res.needs_reauth ? 'neutral' : 'error');
      }
      return res;
    } catch (e: any) {
      const msg = typeof e === 'string' ? e : e?.message || 'YouTube import failed';
      this.youtubeImportMessage = msg;
      if (!silent) {
        navigationStore.showToastNotification(msg, 2000, 'error');
      }
      return null;
    } finally {
      this.isImportingYouTube = false;
    }
  }

  async signOut() {
    if (!hasTauri()) return;
    if (this.syncTimer) {
      clearTimeout(this.syncTimer);
      this.syncTimer = null;
    }
    this.lastError = null;

    try {
      if (isAndroid()) {
        getAndroidBridge()?.signOut();
      }
      await invoke('google_sign_out');
      await this.refreshStatus();
      navigationStore.showToastNotification('Signed out', 1300, 'neutral');
    } catch (e) {
      console.error('[GoogleAuth] Sign-out error:', e);
      navigationStore.showToastNotification('Sign-out failed', 1500, 'error');
    }
  }

  async getFreshAuthProof(): Promise<GoogleAuthProof> {
    try {
      return await invoke<GoogleAuthProof>('get_google_auth_proof');
    } catch (err: any) {
      const msg = typeof err === 'string' ? err : err?.message || '';
      if (isAndroid() && msg.includes('NEEDS_ANDROID_SILENT_REFRESH')) {
        const freshToken = await this.refreshAndroidNativeToken(false);
        this.status = await invoke<GoogleAuthStatus>('google_update_access_token', {
          accessToken: freshToken,
          expiresInSecs: 3300
        });
        return await invoke<GoogleAuthProof>('get_google_auth_proof');
      }
      throw err;
    }
  }

  formatLastSynced(ts: number | null): string {
    if (!ts) return 'Ready to sync';
    const diff = Math.max(0, Math.floor(Date.now() / 1000) - ts);
    if (diff < 60) return 'Synced just now';
    const mins = Math.floor(diff / 60);
    if (mins < 60) return `Synced ${mins}m ago`;
    const hours = Math.floor(mins / 60);
    if (hours < 24) return `Synced ${hours}h ago`;
    return `Synced ${Math.floor(hours / 24)}d ago`;
  }
}

export const googleAuthStore = new GoogleAuthStore();
