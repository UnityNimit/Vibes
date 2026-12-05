import { convertFileSrc, invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import type { CacheItem } from './types';

function extractYouTubeId(raw?: string | null): string | null {
  if (!raw) return null;
  const match = raw.match(/\/vi(?:_webp)?\/([a-zA-Z0-9_-]{11})\//);
  return match ? match[1] : null;
}

class SavedStore {
  items = $state<CacheItem[]>([]);
  savedMap = $derived(new Map<string, CacheItem>(this.items.map(i => [i.id, i])));
  thumbPathMap = $derived.by(() => {
    const map = new Map<string, string>();
    for (const item of this.items) {
      if (!item.local_thumb || !item.thumb) continue;
      const raw = item.thumb.trim();
      if (raw) {
        map.set(raw, item.local_thumb);
        map.set(raw.split('?')[0], item.local_thumb);
      }
    }
    return map;
  });

  private backfillAttempted = false;

  constructor() {
    if (typeof window !== 'undefined') {
      setTimeout(() => {
        this.refresh();
        try {
          if ((window as any).__TAURI_INTERNALS__) {
            listen('cache-updated', () => {
              this.refresh();
            }).catch(() => {});
          }
          window.addEventListener('vibes:network-online', () => {
            if (this.items.some(i => !i.local_thumb)) {
              this.backfillAttempted = false;
              this.maybeBackfillThumbs();
            }
          });
        } catch (_) {}
      }, 50);
    }
  }

  private maybeBackfillThumbs() {
    if (this.backfillAttempted) return;
    if (typeof window === 'undefined' || !(window as any).__TAURI_INTERNALS__) return;
    if (typeof navigator !== 'undefined' && !navigator.onLine) return;
    if (!this.items.some(i => !i.local_thumb)) return;

    this.backfillAttempted = true;
    invoke<boolean>('backfill_cached_thumbs').catch(() => {
      this.backfillAttempted = false;
    });
  }

  async refresh() {
    try {
      if (typeof window !== 'undefined' && (window as any).__TAURI_INTERNALS__) {
        this.items = await invoke<CacheItem[]>('get_all_cached');
        this.maybeBackfillThumbs();
      }
    } catch (e) {
      console.error('Failed to load saved items:', e);
    }
  }

  isSaved(id: string): boolean {
    return this.savedMap.has(id);
  }

  getSize(id: string): number | null {
    const item = this.savedMap.get(id);
    return item ? item.file_size_bytes : null;
  }

  getLocalThumbPath(songId?: string | null, src?: string | null): string | null {
    if (songId) {
      const direct = this.savedMap.get(songId);
      if (direct?.local_thumb) return direct.local_thumb;
    }

    const extractedId = extractYouTubeId(src);
    if (extractedId) {
      const byId = this.savedMap.get(extractedId);
      if (byId?.local_thumb) return byId.local_thumb;
    }

    const raw = (src || '').trim();
    if (raw) {
      return this.thumbPathMap.get(raw) || this.thumbPathMap.get(raw.split('?')[0]) || null;
    }

    return null;
  }

  getLocalThumbAssetUrl(songId?: string | null, src?: string | null): string | null {
    const path = this.getLocalThumbPath(songId, src);
    if (!path) return null;
    if (typeof window !== 'undefined' && (window as any).__TAURI_INTERNALS__) {
      return convertFileSrc(path);
    }
    return null;
  }
}

export const savedStore = new SavedStore();
