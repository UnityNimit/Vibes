import { invoke } from '@tauri-apps/api/core';
import type { SearchPage, Song } from '../types';

export function sanitizeThumbUrl(url?: string): string {
  if (!url) return '';
  if (url.includes('/maxresdefault.jpg')) {
    return url.replace('/maxresdefault.jpg', '/hq720.jpg');
  }
  return url;
}

/**
 * Fetches unique songs from a query pool while preserving per-query continuation
 * tokens so cycling queries resumes deeper pages instead of re-fetching page 1.
 */
export async function fetchFromQueryWithContinuation(
  query: string,
  continuations: Map<string, string | null>,
  exhausted: Set<string>,
  existingIds: Set<string>,
  filterPredicate?: (s: Song) => boolean
): Promise<Song[]> {
  if (exhausted.has(query)) return [];
  const collected: Song[] = [];

  try {
    let page: SearchPage | null = null;
    if (continuations.has(query)) {
      const tok = continuations.get(query);
      if (!tok) {
        exhausted.add(query);
        return [];
      }
      page = await invoke<SearchPage>('search_more', { continuationToken: tok });
    } else {
      page = await invoke<SearchPage>('search_music', { query });
    }

    const nextTok = page?.continuation_token ?? null;
    continuations.set(query, nextTok);
    if (!nextTok) exhausted.add(query);

    for (const raw of page?.songs || []) {
      if (!raw?.id || existingIds.has(raw.id)) continue;
      if (filterPredicate && !filterPredicate(raw)) continue;
      existingIds.add(raw.id);
      collected.push({ ...raw, thumb: sanitizeThumbUrl(raw.thumb) });
    }
  } catch {
    exhausted.add(query);
  }

  return collected;
}

/**
 * Random-walk expansion via YouTube Music's radio graph from existing tracks so
 * infinite carousels never stall even after static query streams exhaust.
 */
export async function expandViaRadioGraph(
  seedIdsPool: string[],
  visitedSeeds: Set<string>,
  existingIds: Set<string>,
  targetCount = 12,
  filterPredicate?: (s: Song) => boolean
): Promise<Song[]> {
  const collected: Song[] = [];
  const unvisited = seedIdsPool.filter((id) => id && !visitedSeeds.has(id));
  if (unvisited.length === 0) return collected;

  let attempts = 0;
  while (collected.length < targetCount && unvisited.length > 0 && attempts < 4) {
    attempts++;
    const idx = Math.floor(Math.random() * unvisited.length);
    const seedId = unvisited.splice(idx, 1)[0];
    visitedSeeds.add(seedId);

    try {
      const page = await invoke<SearchPage>('get_similar_songs', { videoId: seedId });
      for (const raw of page?.songs || []) {
        if (!raw?.id || existingIds.has(raw.id)) continue;
        if (filterPredicate && !filterPredicate(raw)) continue;
        existingIds.add(raw.id);
        collected.push({ ...raw, thumb: sanitizeThumbUrl(raw.thumb) });
      }
    } catch {
      // ignore transient single-seed failures
    }
  }

  return collected;
}
