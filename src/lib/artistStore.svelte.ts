import { invoke } from '@tauri-apps/api/core';
import { navigationStore } from './navigationStore.svelte';
import { formatToastLabel } from './utils';
import type { ArtistDetail, ArtistPreview, PinnedArtist } from './types';

class ArtistStore {
  pinnedArtists = $state<PinnedArtist[]>([]);
  isLoading = $state<boolean>(false);

  constructor() {
    if (typeof window !== 'undefined') {
      setTimeout(() => {
        try {
          if ((window as any).__TAURI_INTERNALS__) {
            void this.refresh();
          }
        } catch (_) {}
      }, 60);
    }
  }

  private emitLibraryChanged() {
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('vibes:library-changed'));
    }
  }

  async refresh() {
    this.isLoading = true;
    try {
      this.pinnedArtists = await invoke<PinnedArtist[]>('get_pinned_artists');
    } catch (e) {
      console.error('Failed to load pinned artists:', e);
    } finally {
      this.isLoading = false;
    }
  }

  isPinned(browseId: string | null | undefined): boolean {
    if (!browseId) return false;
    return this.pinnedArtists.some((a) => a.browse_id === browseId);
  }

  async togglePin(artist: ArtistDetail | ArtistPreview | PinnedArtist): Promise<boolean> {
    if (!artist.browse_id) return false;
    const payload: PinnedArtist = {
      browse_id: artist.browse_id,
      name: artist.name,
      thumb: artist.thumb || '',
      subscribers: 'subscribers' in artist ? artist.subscribers || '' : ('subtitle' in artist ? artist.subtitle || '' : ''),
      pinned_at: Math.floor(Date.now() / 1000)
    };
    try {
      const pinned = await invoke<boolean>('toggle_pin_artist', { artist: payload });
      await this.refresh();
      this.emitLibraryChanged();
      navigationStore.showToastNotification(
        pinned
          ? `Pinned ${formatToastLabel(artist.name)}`
          : `Unpinned ${formatToastLabel(artist.name)}`,
        1500,
        pinned ? 'accent' : 'neutral'
      );
      return pinned;
    } catch (e) {
      console.error('Failed to toggle pin artist:', e);
      navigationStore.showToastNotification('Could not update pinned artist', 1500, 'error');
      return false;
    }
  }
}

export const artistStore = new ArtistStore();
