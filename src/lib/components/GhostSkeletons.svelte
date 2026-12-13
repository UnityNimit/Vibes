<script lang="ts">
  type SkeletonVariant =
    | 'search_all'
    | 'search_songs'
    | 'search_artists'
    | 'search_grid'
    | 'artist_body'
    | 'friend_body'
    | 'album_tracks'
    | 'playlist_tracks'
    | 'curated_shelves';

  interface Props {
    variant: SkeletonVariant;
    rows?: number;
  }

  let { variant, rows = 8 }: Props = $props();

  const titleWidths = ['w-44', 'w-56', 'w-36', 'w-52', 'w-40', 'w-60', 'w-48', 'w-44', 'w-52', 'w-36'];
  const subWidths = ['w-28', 'w-36', 'w-24', 'w-32', 'w-28', 'w-36', 'w-24', 'w-32', 'w-28', 'w-24'];
</script>

{#if variant === 'search_all'}
  <div class="flex flex-col gap-6 w-full pt-1 select-none" aria-busy="true" aria-label="Loading search results">
    <!-- Ghost Top Result Hero Card -->
    <div class="flex items-center gap-4 p-3.5 sm:p-4 rounded-2xl bg-[#101015]/80 border border-white/[0.06] max-w-xl">
      <div class="w-16 h-16 sm:w-20 sm:h-20 rounded-xl vibes-ghost flex-shrink-0"></div>
      <div class="flex flex-col flex-1 gap-2 min-w-0">
        <div class="w-24 h-2.5 rounded-full vibes-ghost"></div>
        <div class="w-44 max-w-[75%] h-4 rounded-lg vibes-ghost"></div>
        <div class="w-32 max-w-[55%] h-3 rounded-md vibes-ghost"></div>
      </div>
    </div>

    <!-- Ghost Artists Carousel -->
    <div class="flex flex-col gap-3">
      <div class="w-16 h-4 rounded-md vibes-ghost"></div>
      <div class="flex gap-4 overflow-hidden">
        {#each Array(4) as _, idx}
          <div class="w-28 sm:w-32 flex-shrink-0 flex flex-col items-center gap-2.5" style="opacity: {1 - idx * 0.14}">
            <div class="w-24 h-24 sm:w-28 sm:h-28 rounded-full vibes-ghost"></div>
            <div class="w-20 h-3 rounded-md vibes-ghost"></div>
            <div class="w-14 h-2.5 rounded-md vibes-ghost"></div>
          </div>
        {/each}
      </div>
    </div>

    <!-- Ghost Albums Carousel -->
    <div class="flex flex-col gap-3">
      <div class="w-16 h-4 rounded-md vibes-ghost"></div>
      <div class="flex gap-3.5 overflow-hidden">
        {#each Array(4) as _, idx}
          <div class="w-36 sm:w-40 flex-shrink-0 flex flex-col gap-2" style="opacity: {1 - idx * 0.12}">
            <div class="w-full aspect-square rounded-2xl vibes-ghost"></div>
            <div class="w-28 h-3.5 rounded-md vibes-ghost"></div>
            <div class="w-20 h-2.5 rounded-md vibes-ghost"></div>
          </div>
        {/each}
      </div>
    </div>

    <!-- Ghost Song Rows -->
    <div class="flex flex-col gap-1.5">
      <div class="w-14 h-4 rounded-md vibes-ghost mb-1"></div>
      {#each Array(5) as _, i}
        <div class="flex items-center justify-between gap-3 px-2.5 py-2.5 rounded-xl">
          <div class="flex items-center gap-3 min-w-0 flex-1">
            <div class="w-11 h-11 rounded-lg vibes-ghost flex-shrink-0"></div>
            <div class="flex flex-col gap-2 min-w-0 flex-1">
              <div class="{titleWidths[i % titleWidths.length]} max-w-[75%] h-3.5 rounded-md vibes-ghost"></div>
              <div class="{subWidths[i % subWidths.length]} max-w-[50%] h-2.5 rounded-md vibes-ghost"></div>
            </div>
          </div>
          <div class="w-9 h-2.5 rounded-md vibes-ghost flex-shrink-0"></div>
        </div>
      {/each}
    </div>
  </div>
{:else if variant === 'search_artists'}
  <div class="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-6 gap-4 pt-2 select-none" aria-busy="true">
    {#each Array(rows) as _, i}
      <div class="flex flex-col items-center gap-2.5" style="opacity: {Math.max(0.45, 1 - i * 0.06)}">
        <div class="w-24 h-24 sm:w-28 sm:h-28 rounded-full vibes-ghost"></div>
        <div class="w-24 h-3.5 rounded-md vibes-ghost"></div>
        <div class="w-16 h-2.5 rounded-md vibes-ghost"></div>
      </div>
    {/each}
  </div>
{:else if variant === 'search_grid'}
  <div class="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-6 gap-4 pt-2 select-none" aria-busy="true">
    {#each Array(rows) as _, i}
      <div class="flex flex-col gap-2" style="opacity: {Math.max(0.45, 1 - i * 0.06)}">
        <div class="w-full aspect-square rounded-2xl vibes-ghost"></div>
        <div class="{titleWidths[i % titleWidths.length]} max-w-[85%] h-3.5 rounded-md vibes-ghost"></div>
        <div class="{subWidths[i % subWidths.length]} max-w-[60%] h-2.5 rounded-md vibes-ghost"></div>
      </div>
    {/each}
  </div>
{:else if variant === 'search_songs' || variant === 'playlist_tracks'}
  <div class="flex flex-col gap-1.5 pt-1 select-none" aria-busy="true">
    {#each Array(rows) as _, i}
      <div class="flex items-center justify-between gap-3 px-2.5 py-2.5 rounded-xl" style="opacity: {Math.max(0.4, 1 - i * 0.05)}">
        <div class="flex items-center gap-3 min-w-0 flex-1">
          {#if variant === 'playlist_tracks'}
            <div class="w-5 h-3 rounded vibes-ghost flex-shrink-0"></div>
          {/if}
          <div class="w-11 h-11 rounded-lg vibes-ghost flex-shrink-0"></div>
          <div class="flex flex-col gap-2 min-w-0 flex-1">
            <div class="{titleWidths[i % titleWidths.length]} max-w-[72%] h-3.5 rounded-md vibes-ghost"></div>
            <div class="{subWidths[i % subWidths.length]} max-w-[46%] h-2.5 rounded-md vibes-ghost"></div>
          </div>
        </div>
        <div class="w-9 h-2.5 rounded-md vibes-ghost flex-shrink-0"></div>
      </div>
    {/each}
  </div>
{:else if variant === 'album_tracks'}
  <div class="flex flex-col gap-1.5 pt-1 select-none" aria-busy="true">
    {#each Array(rows) as _, i}
      <div class="flex items-center justify-between gap-3 px-2.5 py-2.5 rounded-xl" style="opacity: {Math.max(0.4, 1 - i * 0.05)}">
        <div class="flex items-center gap-3.5 min-w-0 flex-1">
          <span class="w-6 text-center text-xs font-mono text-neutral-700 flex-shrink-0">{i + 1}</span>
          <div class="flex flex-col gap-2 min-w-0 flex-1">
            <div class="{titleWidths[i % titleWidths.length]} max-w-[70%] h-3.5 rounded-md vibes-ghost"></div>
            <div class="{subWidths[i % subWidths.length]} max-w-[42%] h-2.5 rounded-md vibes-ghost"></div>
          </div>
        </div>
        <div class="w-9 h-2.5 rounded-md vibes-ghost flex-shrink-0"></div>
      </div>
    {/each}
  </div>
{:else if variant === 'artist_body'}
  <div class="flex flex-col gap-7 select-none" aria-busy="true">
    <!-- Ghost Top Songs -->
    <div class="flex flex-col gap-2">
      <div class="w-24 h-4 rounded-md vibes-ghost mb-1"></div>
      {#each Array(5) as _, i}
        <div class="flex items-center justify-between gap-3 px-2.5 py-2 rounded-xl" style="opacity: {1 - i * 0.08}">
          <div class="flex items-center gap-3 min-w-0 flex-1">
            <span class="w-5 text-center text-xs font-mono text-neutral-700">{i + 1}</span>
            <div class="w-11 h-11 rounded-lg vibes-ghost flex-shrink-0"></div>
            <div class="flex flex-col gap-2 min-w-0 flex-1">
              <div class="{titleWidths[i % titleWidths.length]} max-w-[70%] h-3.5 rounded-md vibes-ghost"></div>
              <div class="{subWidths[i % subWidths.length]} max-w-[45%] h-2.5 rounded-md vibes-ghost"></div>
            </div>
          </div>
          <div class="w-8 h-2.5 rounded-md vibes-ghost flex-shrink-0"></div>
        </div>
      {/each}
    </div>

    <!-- Ghost Albums Row -->
    <div class="flex flex-col gap-3">
      <div class="w-20 h-4 rounded-md vibes-ghost"></div>
      <div class="flex gap-3.5 overflow-hidden">
        {#each Array(4) as _, idx}
          <div class="w-36 sm:w-44 flex-shrink-0 flex flex-col gap-2" style="opacity: {1 - idx * 0.12}">
            <div class="w-full aspect-square rounded-2xl vibes-ghost"></div>
            <div class="w-28 h-3.5 rounded-md vibes-ghost"></div>
            <div class="w-16 h-2.5 rounded-md vibes-ghost"></div>
          </div>
        {/each}
      </div>
    </div>
  </div>
{:else if variant === 'friend_body'}
  <div class="flex flex-col gap-7 select-none" aria-busy="true">
    <!-- Ghost Stats Strip -->
    <div class="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
      {#each Array(4) as _, idx}
        <div class="p-3.5 rounded-2xl bg-white/[0.03] border border-white/[0.06] flex flex-col gap-2" style="opacity: {1 - idx * 0.08}">
          <div class="w-16 h-2.5 rounded vibes-ghost"></div>
          <div class="w-14 h-5 rounded-md vibes-ghost"></div>
        </div>
      {/each}
    </div>

    <!-- Ghost Heavy Rotation -->
    <div class="flex flex-col gap-2">
      <div class="w-36 h-4 rounded-md vibes-ghost mb-1"></div>
      {#each Array(4) as _, i}
        <div class="flex items-center justify-between gap-3 px-2.5 py-2 rounded-xl" style="opacity: {1 - i * 0.1}">
          <div class="flex items-center gap-3 min-w-0 flex-1">
            <span class="w-5 text-center text-xs font-mono text-neutral-700">{i + 1}</span>
            <div class="w-11 h-11 rounded-lg vibes-ghost flex-shrink-0"></div>
            <div class="flex flex-col gap-2 min-w-0 flex-1">
              <div class="{titleWidths[i % titleWidths.length]} max-w-[70%] h-3.5 rounded-md vibes-ghost"></div>
              <div class="{subWidths[i % subWidths.length]} max-w-[45%] h-2.5 rounded-md vibes-ghost"></div>
            </div>
          </div>
          <div class="w-10 h-3 rounded-full vibes-ghost flex-shrink-0"></div>
        </div>
      {/each}
    </div>

    <!-- Ghost Pinned Artists Row -->
    <div class="flex flex-col gap-3">
      <div class="w-28 h-4 rounded-md vibes-ghost"></div>
      <div class="flex gap-4 overflow-hidden">
        {#each Array(4) as _, idx}
          <div class="w-24 sm:w-28 flex-shrink-0 flex flex-col items-center gap-2" style="opacity: {1 - idx * 0.12}">
            <div class="w-20 h-20 sm:w-24 sm:h-24 rounded-full vibes-ghost"></div>
            <div class="w-16 h-3 rounded-md vibes-ghost"></div>
          </div>
        {/each}
      </div>
    </div>

    <!-- Ghost Playlists Row -->
    <div class="flex flex-col gap-3">
      <div class="w-28 h-4 rounded-md vibes-ghost"></div>
      <div class="flex gap-3.5 overflow-hidden">
        {#each Array(3) as _, idx}
          <div class="w-36 sm:w-44 flex-shrink-0 flex flex-col gap-2" style="opacity: {1 - idx * 0.12}">
            <div class="w-full aspect-square rounded-2xl vibes-ghost"></div>
            <div class="w-28 h-3.5 rounded-md vibes-ghost"></div>
            <div class="w-16 h-2.5 rounded-md vibes-ghost"></div>
          </div>
        {/each}
      </div>
    </div>
  </div>
{:else if variant === 'curated_shelves'}
  <div class="flex flex-col gap-6 pt-1 select-none" aria-busy="true">
    {#each Array(2) as _, sIdx}
      <div class="flex flex-col gap-3" style="opacity: {1 - sIdx * 0.15}">
        <div class="w-32 h-3.5 rounded-md vibes-ghost"></div>
        <div class="flex gap-3.5 overflow-hidden">
          {#each Array(4) as _, cIdx}
            <div class="w-36 sm:w-44 flex-shrink-0 flex flex-col gap-2 p-2" style="opacity: {1 - cIdx * 0.1}">
              <div class="w-full aspect-square rounded-xl vibes-ghost"></div>
              <div class="w-28 h-3.5 rounded-md vibes-ghost"></div>
              <div class="w-24 h-2.5 rounded-md vibes-ghost"></div>
            </div>
          {/each}
        </div>
      </div>
    {/each}
  </div>
{/if}
