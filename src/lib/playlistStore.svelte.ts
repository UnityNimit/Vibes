import { invoke } from '@tauri-apps/api/core';
import { navigationStore } from './navigationStore.svelte';
import { formatToastLabel, MAX_PLAYLIST_NAME_LENGTH } from './utils';
import type { AlbumDetail, Playlist, PlaylistDetail, ShowcasePlaylist, Song } from './types';

function sanitizeAlbumPlaylistId(browseId: string): string {
  return `alb_${browseId.trim().replace(/[^a-zA-Z0-9_-]/g, '')}`;
}

class PlaylistStore {
  playlists = $state<Playlist[]>([]);
  userPlaylists = $derived<Playlist[]>(this.playlists.filter((p) => p.kind !== 'album'));
  savedAlbums = $derived<Playlist[]>(this.playlists.filter((p) => p.kind === 'album'));
  isLoading = $state<boolean>(false);
  selectedPlaylistId = $state<string | null>(null);
  selectedSystemId = $state<'liked' | 'saved' | null>(null);
  createToggleSeq = $state<number>(0);
  importOpenSeq = $state<number>(0);
  isCreatingUi = $state<boolean>(false);
  private lastLimitToastAt = 0;

  requestToggleCreate() {
    this.createToggleSeq += 1;
  }

  requestOpenImportModal() {
    this.importOpenSeq += 1;
  }

  setCreatingUi(val: boolean) {
    this.isCreatingUi = val;
  }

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

  isAlbumSaved(browseId: string | null | undefined): boolean {
    if (!browseId) return false;
    const expectedId = sanitizeAlbumPlaylistId(browseId);
    return this.savedAlbums.some((p) => p.id === expectedId || p.browse_id === browseId);
  }

  async toggleSaveAlbum(album: AlbumDetail): Promise<boolean> {
    if (!album.browse_id) return false;
    const nowSec = Math.floor(Date.now() / 1000);
    const payload: Playlist = {
      id: sanitizeAlbumPlaylistId(album.browse_id),
      name: album.title || 'Saved Album',
      created_at: nowSec,
      updated_at: nowSec,
      songs: album.tracks,
      kind: 'album',
      browse_id: album.browse_id,
      artist: album.artist,
      year: album.year,
      cover_thumb: album.thumb
    };
    try {
      const saved = await invoke<boolean>('toggle_save_album', { albumPlaylist: payload });
      await this.refresh();
      this.emitLibraryChanged();
      navigationStore.showToastNotification(
        saved
          ? `Saved "${formatToastLabel(album.title)}"`
          : `Removed "${formatToastLabel(album.title)}"`,
        1500,
        saved ? 'accent' : 'neutral'
      );
      return saved;
    } catch (e) {
      console.error('Failed to save album:', e);
      navigationStore.showToastNotification('Could not save album', 1500, 'error');
      return false;
    }
  }

  isCuratedPlaylistSaved(browseId: string | null | undefined): boolean {
    if (!browseId) return false;
    return this.userPlaylists.some((p) => p.browse_id === browseId);
  }

  async saveCuratedPlaylist(detail: PlaylistDetail): Promise<Playlist | null> {
    if (!detail.browse_id || detail.tracks.length === 0) return null;
    try {
      const pl = await invoke<Playlist>('save_browse_playlist', { detail });
      await this.refresh();
      this.emitLibraryChanged();
      navigationStore.showToastNotification(
        `Saved "${formatToastLabel(pl.name)}" (${pl.songs.length})`,
        1600,
        'accent'
      );
      return pl;
    } catch (e) {
      console.error('Failed to save curated playlist:', e);
      navigationStore.showToastNotification('Could not save playlist', 1600, 'error');
      return null;
    }
  }

  async saveShowcasePlaylistCopy(
    showcase: ShowcasePlaylist,
    friendName: string
  ): Promise<Playlist | null> {
    const rawName = (showcase.name || `${friendName}'s Mix`).trim().replace(/\s+/g, ' ');
    const targetName = rawName.slice(0, MAX_PLAYLIST_NAME_LENGTH) || 'Friend Mix';
    try {
      const pl = await invoke<Playlist>('create_playlist', { name: targetName });
      for (const song of showcase.tracks) {
        if (!song?.id) continue;
        await invoke('toggle_in_playlist', { playlistId: pl.id, song });
      }
      await this.refresh();
      this.emitLibraryChanged();
      navigationStore.showToastNotification(
        `Saved "${formatToastLabel(targetName)}" (${showcase.tracks.length})`,
        1600,
        'accent'
      );
      return pl;
    } catch (e) {
      console.error('Failed to save friend playlist copy:', e);
      navigationStore.showToastNotification('Could not save playlist copy', 1600, 'error');
      return null;
    }
  }
}

export const playlistStore = new PlaylistStore();
