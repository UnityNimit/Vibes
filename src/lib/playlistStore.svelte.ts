import { invoke } from '@tauri-apps/api/core';
import { navigationStore } from './navigationStore.svelte';
import { formatToastLabel, MAX_PLAYLIST_NAME_LENGTH } from './utils';
import type { Playlist, Song } from './types';

class PlaylistStore {
  playlists = $state<Playlist[]>([]);
  isLoading = $state<boolean>(false);
  selectedPlaylistId = $state<string | null>(null);
  selectedSystemId = $state<'liked' | 'saved' | null>(null);
  private lastLimitToastAt = 0;

  selectPlaylist(id: string | null) {
    this.selectedSystemId = null;
    this.selectedPlaylistId = id;
  }

  selectSystem(id: 'liked' | 'saved' | null) {
    this.selectedPlaylistId = null;
    this.selectedSystemId = id;
  }

  clearSelection() {
    this.selectedPlaylistId = null;
    this.selectedSystemId = null;
  }

  constructor() {
    if (typeof window !== 'undefined') {
      setTimeout(() => {
        try {
          if ((window as any).__TAURI_INTERNALS__) {
            this.refresh();
          }
        } catch (_) {}
      }, 50);
    }
  }

  private notifyLimitReached() {
    const now = Date.now();
    if (now - this.lastLimitToastAt < 900) return;
    this.lastLimitToastAt = now;
    navigationStore.showToastNotification(`Max ${MAX_PLAYLIST_NAME_LENGTH} chars`, 1600, 'error');
  }

  sanitizeNameInput(raw: string): string {
    if (raw.length > MAX_PLAYLIST_NAME_LENGTH) {
      this.notifyLimitReached();
      return raw.slice(0, MAX_PLAYLIST_NAME_LENGTH);
    }
    return raw;
  }

  notifyIfOversizedPaste(e: ClipboardEvent, currentLen = 0, selectionLen = 0) {
    const pasted = e.clipboardData?.getData('text') ?? '';
    if (!pasted) return;
    const projectedLen = currentLen - selectionLen + pasted.length;
    if (projectedLen > MAX_PLAYLIST_NAME_LENGTH) {
      this.notifyLimitReached();
    }
  }

  private emitLibraryChanged() {
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('vibes:library-changed'));
    }
  }

  private validateName(name: string): string | null {
    const clean = name.trim().replace(/\s+/g, ' ');
    if (!clean) {
      navigationStore.showToastNotification('Enter a name', 1500, 'error');
      return null;
    }
    if (clean.length > MAX_PLAYLIST_NAME_LENGTH) {
      this.notifyLimitReached();
      return null;
    }
    return clean;
  }

  async refresh() {
    this.isLoading = true;
    try {
      this.playlists = await invoke<Playlist[]>('get_playlists');
    } catch (e) {
      console.error('Failed to load playlists:', e);
    } finally {
      this.isLoading = false;
    }
  }

  async create(name: string): Promise<Playlist | null> {
    const clean = this.validateName(name);
    if (!clean) return null;
    try {
      const pl = await invoke<Playlist>('create_playlist', { name: clean });
      await this.refresh();
      this.emitLibraryChanged();
      navigationStore.showToastNotification(`Created "${formatToastLabel(clean)}"`, 1500, 'accent');
      return pl;
    } catch (e) {
      console.error('Failed to create playlist:', e);
      navigationStore.showToastNotification('Create failed', 1600, 'error');
      return null;
    }
  }

  async importFromUrl(url: string): Promise<Playlist | null> {
    const clean = url.trim();
    if (!clean) return null;
    this.isLoading = true;
    try {
      const pl = await invoke<Playlist>('import_external_playlist', { url: clean });
      await this.refresh();
      this.emitLibraryChanged();
      navigationStore.showToastNotification(
        `Imported "${formatToastLabel(pl.name)}" (${pl.songs.length})`,
        1800,
        'accent'
      );
      return pl;
    } catch (e: any) {
      console.error('Failed to import playlist:', e);
      navigationStore.showToastNotification('Import failed', 1800, 'error');
      throw e;
    } finally {
      this.isLoading = false;
    }
  }

  async delete(id: string) {
    try {
      const pl = this.playlists.find((p) => p.id === id);
      const plName = pl?.name ?? 'playlist';
      await invoke('delete_playlist', { id });
      await this.refresh();
      this.emitLibraryChanged();
      navigationStore.showToastNotification(`Deleted "${formatToastLabel(plName)}"`, 1500, 'neutral');
    } catch (e) {
      console.error('Failed to delete playlist:', e);
      navigationStore.showToastNotification('Delete failed', 1600, 'error');
    }
  }

  async rename(id: string, name: string) {
    const clean = this.validateName(name);
    if (!clean) return;
    try {
      await invoke('rename_playlist', { id, name: clean });
      await this.refresh();
      this.emitLibraryChanged();
      navigationStore.showToastNotification(`Renamed "${formatToastLabel(clean)}"`, 1500, 'accent');
    } catch (e) {
      console.error('Failed to rename playlist:', e);
      navigationStore.showToastNotification('Rename failed', 1600, 'error');
    }
  }

  async toggleSong(playlistId: string, song: Song): Promise<boolean> {
    try {
      const pl = this.playlists.find((p) => p.id === playlistId);
      const plName = pl?.name ?? 'playlist';
      const added = await invoke<boolean>('toggle_in_playlist', { playlistId, song });
      await this.refresh();
      this.emitLibraryChanged();
      navigationStore.showToastNotification(
        added ? `Added to "${formatToastLabel(plName)}"` : `Removed from "${formatToastLabel(plName)}"`,
        1400,
        added ? 'accent' : 'neutral'
      );
      return added;
    } catch (e) {
      console.error('Failed to toggle song in playlist:', e);
      navigationStore.showToastNotification('Update failed', 1600, 'error');
      return false;
    }
  }

  async removeSong(playlistId: string, songId: string) {
    try {
      const pl = this.playlists.find((p) => p.id === playlistId);
      const plName = pl?.name ?? 'playlist';
      await invoke('remove_from_playlist', { playlistId, songId });
      await this.refresh();
      this.emitLibraryChanged();
      navigationStore.showToastNotification(`Removed from "${formatToastLabel(plName)}"`, 1400, 'neutral');
    } catch (e) {
      console.error('Failed to remove song from playlist:', e);
      navigationStore.showToastNotification('Remove failed', 1600, 'error');
    }
  }

  isSongInPlaylist(playlistId: string, songId: string): boolean {
    const pl = this.playlists.find((p) => p.id === playlistId);
    return pl ? pl.songs.some((s) => s.id === songId) : false;
  }

  isSongInAnyPlaylist(songId: string): boolean {
    if (!songId) return false;
    return this.playlists.some((p) => p.songs.some((s) => s.id === songId));
  }
}

export const playlistStore = new PlaylistStore();
