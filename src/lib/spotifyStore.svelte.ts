import { invoke } from '@tauri-apps/api/core';
import { isAndroid, isIOS } from './platform';
import { playlistStore } from './playlistStore.svelte';
import { navigationStore } from './navigationStore.svelte';
import type { Playlist } from './types';

export interface SpotifyAuthStatus {
  signed_in: boolean;
  user_name: string | null;
  user_email: string | null;
  avatar_url: string | null;
  client_id: string;
  is_configured: boolean;
  last_synced_at: number | null;
}

export interface PlaylistSyncResult {
  ok: boolean;
  provider: string;
  imported_count: number;
  updated_count: number;
  skipped_count: number;
  track_count: number;
  needs_reauth: boolean;
  message: string;
  playlists: Playlist[];
}

interface SpotifyMobileOAuthPrep {
  is_configured: boolean;
  auth_url: string;
  callback_scheme: string;
}

const DEFAULT_SPOTIFY_STATUS: SpotifyAuthStatus = {
  signed_in: false,
  user_name: null,
  user_email: null,
  avatar_url: null,
  client_id: '',
  is_configured: false,
  last_synced_at: null,
};

function hasTauri(): boolean {
  return typeof window !== 'undefined' && Boolean((window as any).__TAURI_INTERNALS__);
}

function isCancelError(msg: string): boolean {
  const lower = msg.toLowerCase();
  return lower.includes('cancelled') || lower.includes('canceled') || lower.includes('access_denied');
}

class SpotifyStore {
  status = $state<SpotifyAuthStatus>({ ...DEFAULT_SPOTIFY_STATUS });
  isConnecting = $state<boolean>(false);
  isImporting = $state<boolean>(false);
  lastMessage = $state<string>('');
  lastError = $state<string | null>(null);
  private initialized = false;

  init() {
    if (this.initialized || typeof window === 'undefined') return;
    this.initialized = true;
    if (!hasTauri()) return;
    void this.refreshStatus().then(() => {
      if (this.status.signed_in && navigator.onLine) {
        const now = Math.floor(Date.now() / 1000);
        const last = this.status.last_synced_at ?? 0;
        if (now - last > 3600) {
          void this.importPlaylists(true, true);
        }
      }
    });
  }

  async refreshStatus(): Promise<SpotifyAuthStatus> {
    if (!hasTauri()) return this.status;
    try {
      this.status = await invoke<SpotifyAuthStatus>('get_spotify_auth_status');
    } catch (e) {
      console.error('[SpotifyStore] refreshStatus failed:', e);
    }
    return this.status;
  }

  async setClientId(clientId: string): Promise<boolean> {
    if (!hasTauri()) return false;
    this.lastError = null;
    try {
      this.status = await invoke<SpotifyAuthStatus>('set_spotify_client_id', {
        clientId: clientId.trim(),
      });
      navigationStore.showToastNotification(
        this.status.is_configured ? 'Spotify Client ID saved' : 'Spotify Client ID cleared',
        1500,
        'accent'
      );
      return true;
    } catch (e: any) {
      const msg = typeof e === 'string' ? e : e?.message || 'Invalid Client ID';
      this.lastError = msg;
      navigationStore.showToastNotification(msg, 1800, 'error');
      return false;
    }
  }

  async signIn(): Promise<boolean> {
    if (!hasTauri() || this.isConnecting) return false;
    this.isConnecting = true;
    this.lastError = null;
    this.lastMessage = '';
    try {
      let next: SpotifyAuthStatus;
      if (isAndroid()) {
        next = await this.signInAndroid();
      } else if (isIOS()) {
        next = await this.signInIOS();
      } else {
        next = await invoke<SpotifyAuthStatus>('spotify_sign_in_desktop');
      }
      this.status = next;
      if (next.signed_in) {
        const label = next.user_name || 'Spotify';
        navigationStore.showToastNotification(`Connected to ${label} — importing…`, 2200, 'accent');
        void this.importPlaylists(true, false);
        return true;
      }
      return false;
    } catch (e: any) {
      const msg = typeof e === 'string' ? e : e?.message || 'Spotify login failed';
      if (isCancelError(msg)) return false;
      this.lastError = msg;
      navigationStore.showToastNotification(msg, 2200, 'error');
      return false;
    } finally {
      this.isConnecting = false;
    }
  }

  private async signInAndroid(): Promise<SpotifyAuthStatus> {
    const prep = await invoke<SpotifyMobileOAuthPrep>('spotify_prepare_mobile_oauth');
    if (!prep.is_configured || !prep.auth_url) {
      throw new Error('Configure Spotify Client ID in Settings first (redirect: vibes://spotify-callback)');
    }
    const bridge = (window as any).AndroidMediaNotification;
    const openUrl = async (url: string) => {
      try {
        await invoke('plugin:opener|open_url', { url });
      } catch {
        window.open(url, '_blank');
      }
    };
    const callbackUrl = await new Promise<string>((resolve, reject) => {
      const w = window as any;
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error('Spotify login timed out'));
      }, 180_000);
      const cleanup = () => {
        clearTimeout(timer);
        delete w.__onSpotifyOAuthCallback;
      };
      w.__onSpotifyOAuthCallback = (url: string) => {
        cleanup();
        resolve(url);
      };
      if (bridge?.openExternalUrl) {
        bridge.openExternalUrl(prep.auth_url);
      } else {
        void openUrl(prep.auth_url);
      }
    });
    return await invoke<SpotifyAuthStatus>('spotify_complete_mobile_oauth', { callbackUrl });
  }

  private async signInIOS(): Promise<SpotifyAuthStatus> {
    const prep = await invoke<SpotifyMobileOAuthPrep>('spotify_prepare_mobile_oauth');
    if (!prep.is_configured || !prep.auth_url) {
      throw new Error('Configure Spotify Client ID in Settings first (redirect: vibes://spotify-callback)');
    }
    const callbackUrl = await invoke<string>('plugin:auth-session|start', {
      authUrl: prep.auth_url,
      callbackUrlScheme: prep.callback_scheme,
    });
    return await invoke<SpotifyAuthStatus>('spotify_complete_mobile_oauth', { callbackUrl });
  }

  async importPlaylists(respectDeletes = false, silent = false): Promise<PlaylistSyncResult | null> {
    if (!hasTauri() || this.isImporting) return null;
    this.isImporting = true;
    this.lastError = null;
    try {
      const res = await invoke<PlaylistSyncResult>('import_spotify_account_playlists', {
        respectDeletes,
      });
      if (Array.isArray(res.playlists)) {
        playlistStore.playlists = res.playlists;
      }
      this.lastMessage = res.message;
      if (!res.ok) {
        this.lastError = res.message;
        if (!silent) {
          navigationStore.showToastNotification(res.message, 2400, 'error');
        }
      } else {
        if (res.imported_count > 0 || res.updated_count > 0) {
          window.dispatchEvent(new CustomEvent('vibes:library-changed'));
        }
        if (!silent) {
          navigationStore.showToastNotification(res.message, 2200, 'accent');
        }
      }
      await this.refreshStatus();
      return res;
    } catch (e: any) {
      const msg = typeof e === 'string' ? e : e?.message || 'Spotify import failed';
      this.lastError = msg;
      if (!silent) {
        navigationStore.showToastNotification(msg, 2200, 'error');
      }
      return null;
    } finally {
      this.isImporting = false;
    }
  }

  async signOut() {
    if (!hasTauri()) return;
    try {
      this.status = await invoke<SpotifyAuthStatus>('spotify_sign_out');
      this.lastMessage = '';
      this.lastError = null;
      navigationStore.showToastNotification('Spotify disconnected', 1400, 'neutral');
    } catch (e: any) {
      navigationStore.showToastNotification('Could not disconnect Spotify', 1500, 'error');
    }
  }
}

export const spotifyStore = new SpotifyStore();
