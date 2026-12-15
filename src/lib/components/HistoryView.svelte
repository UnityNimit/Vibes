<script lang="ts">
  import { isMobile } from '../platform';
  import { player } from '../player.svelte';
  import { tasteProfile } from '../recommendation/tasteProfile.svelte';
  import { socialStore } from '../socialStore.svelte';
  import { googleAuthStore } from '../googleAuthStore.svelte';
  import { navigationStore } from '../navigationStore.svelte';
  import { songContextMenu, songContextMenuStore } from '../songContextMenuStore.svelte';
  import { popItem } from '../popAction';
  import { settings, THEMES } from '../settings.svelte';
  import { cleanArtistName, parseDurationToSeconds } from '../utils';
  import { renderReceiptCard, renderWeeklyRecapCard } from '../shareCards';
  import ShareCardModal from './ShareCardModal.svelte';
  import TrackImage from './TrackImage.svelte';
  import PlayingEqualizer from './PlayingEqualizer.svelte';
  import type { UsageChartPoint, UsageRange } from '../recommendation/types';
  import type { Song } from '../types';

  let selectedRange = $state<UsageRange>('all');
  let hoveredIdx = $state<number | null>(null);
  let manualSyncing = $state(false);
  let chartSvgEl = $state<SVGSVGElement | null>(null);
  let shareOpen = $state(false);
  let shareTitle = $state('');
  let shareFilename = $state('vibes-card.png');
  let shareBlob = $state<Blob | null>(null);
  let shareGenerating = $state(false);

  function getAccentHex(): string {
    return THEMES.find((t) => t.id === settings.accentTheme)?.bg ?? '#a855f7';
  }

  function inferVibeTag(topArtist: string, totalSecs: number): string {
    if (totalSecs >= 20 * 3600) return 'All Day Heavy';
    if (totalSecs >= 8 * 3600) return 'Main Character';
    if (topArtist && topArtist.length > 0) return 'On Repeat';
    return 'Fresh Wave';
  }

  async function openWeeklyRecapCard() {
    shareTitle = 'Weekly Recap';
    shareFilename = 'vibes-weekly-recap.png';
    shareBlob = null;
    shareGenerating = true;
    shareOpen = true;
    try {
      const weekSeries = tasteProfile.getUsageChartSeries('week');
      const topAff = Object.values(tasteProfile.artistAffinities).sort((a, b) => b.score - a.score)[0];
      const topHist = [...tasteProfile.history].sort((a, b) => (b.playCount || 1) - (a.playCount || 1))[0];
      const topArtist = topAff?.artist || (topHist ? cleanArtistName(topHist.song.artist) : 'Your Sound');
      shareBlob = await renderWeeklyRecapCard({
        userName: socialStore.displayName || googleAuthStore.status.user?.name || 'Listener',
        accentHex: getAccentHex(),
        weekSeconds: summary.weekSeconds,
        monthSeconds: summary.monthSeconds,
        activeDays: summary.activeDays,
        dailyBars: weekSeries.map((p) => ({ label: p.label.slice(0, 1), seconds: p.seconds })),
        topArtist,
        topSong: topHist?.song ?? null,
        vibeTag: inferVibeTag(topArtist, summary.weekSeconds),
      });
    } catch {
      navigationStore.showToastNotification('Could not render recap', 1500, 'error');
      shareOpen = false;
    } finally {
      shareGenerating = false;
    }
  }

  async function openReceiptCard() {
    const rangeLabel = selectedRange === 'week' ? 'This Week' : selectedRange === 'month' ? 'This Month' : 'All Time';
    shareTitle = `Vibesify · ${rangeLabel}`;
    shareFilename = `vibes-receipt-${selectedRange}.png`;
    shareBlob = null;
    shareGenerating = true;
    shareOpen = true;
    try {
      const sorted = [...tasteProfile.history]
        .sort((a, b) => (b.playCount || 1) - (a.playCount || 1) || b.playedAt - a.playedAt)
        .slice(0, 10)
        .map((h) => ({
          song: h.song,
          playCount: Math.max(1, h.playCount || 1),
          durationSec: parseDurationToSeconds(h.song.duration || ''),
        }));
      const totalSecs = sorted.reduce((acc, t) => acc + t.durationSec * t.playCount, 0) || activeOption.seconds;
      shareBlob = await renderReceiptCard({
        userName: socialStore.displayName || googleAuthStore.status.user?.name || 'Guest',
        accentHex: getAccentHex(),
        rangeLabel,
        tracks: sorted,
        totalSeconds: totalSecs,
      });
    } catch {
      navigationStore.showToastNotification('Could not render receipt', 1500, 'error');
      shareOpen = false;
    } finally {
      shareGenerating = false;
    }
  }

  const summary = $derived(tasteProfile.getUsageTotals());
  const chartPoints = $derived(tasteProfile.getUsageChartSeries(selectedRange));
  const recentHistory = $derived(tasteProfile.history.slice(0, 100));
  const recentSongs = $derived<Song[]>(recentHistory.map((h) => h.song));

  const rangeOptions = $derived<Array<{ id: UsageRange; label: string; seconds: number }>>([
    { id: 'all', label: 'All Time', seconds: summary.allTimeSeconds },
    { id: 'week', label: 'This Week', seconds: summary.weekSeconds },
    { id: 'month', label: 'This Month', seconds: summary.monthSeconds },
  ]);

  const activeOption = $derived(
    rangeOptions.find((o) => o.id === selectedRange) || rangeOptions[0]
  );

  // Chart coordinate geometry
  const SVG_W = 640;
  const SVG_H = 196;
  const PAD_L = 16;
  const PAD_R = 16;
  const PAD_T = 22;
  const PAD_B = 28;
  const PLOT_W = SVG_W - PAD_L - PAD_R;
  const PLOT_H = SVG_H - PAD_T - PAD_B;
  const BASE_Y = PAD_T + PLOT_H;

  const maxSeconds = $derived(
    Math.max(60, ...chartPoints.map((p) => p.seconds))
  );

  interface PlotCoord {
    x: number;
    y: number;
    point: UsageChartPoint;
    idx: number;
  }

  const coords = $derived.by<PlotCoord[]>(() => {
    const n = chartPoints.length;
    if (n === 0) return [];
    return chartPoints.map((pt, idx) => {
      const x = n === 1 ? PAD_L + PLOT_W / 2 : PAD_L + (idx / (n - 1)) * PLOT_W;
      const ratio = Math.min(1, Math.max(0, pt.seconds / maxSeconds));
      const y = BASE_Y - ratio * PLOT_H;
      return { x, y, point: pt, idx };
    });
  });

  // Only plot continuous line through non-future points so week/month curves stop cleanly at Today
  const activeCoords = $derived(coords.filter((c) => !c.point.isFuture));

  function buildSmoothPath(pts: PlotCoord[]): string {
    if (pts.length === 0) return '';
    if (pts.length === 1) return `M ${pts[0].x.toFixed(1)} ${pts[0].y.toFixed(1)}`;
    let d = `M ${pts[0].x.toFixed(1)} ${pts[0].y.toFixed(1)}`;
    for (let i = 0; i < pts.length - 1; i++) {
      const p0 = pts[Math.max(0, i - 1)];
      const p1 = pts[i];
      const p2 = pts[i + 1];
      const p3 = pts[Math.min(pts.length - 1, i + 2)];

      const cp1x = p1.x + (p2.x - p0.x) / 6;
      const cp1y = Math.min(BASE_Y, Math.max(PAD_T - 4, p1.y + (p2.y - p0.y) / 6));
      const cp2x = p2.x - (p3.x - p1.x) / 6;
      const cp2y = Math.min(BASE_Y, Math.max(PAD_T - 4, p2.y - (p3.y - p1.y) / 6));

      d += ` C ${cp1x.toFixed(1)} ${cp1y.toFixed(1)}, ${cp2x.toFixed(1)} ${cp2y.toFixed(1)}, ${p2.x.toFixed(1)} ${p2.y.toFixed(1)}`;
    }
    return d;
  }

  const linePath = $derived(buildSmoothPath(activeCoords));
  const areaPath = $derived.by(() => {
    if (activeCoords.length < 2 || !linePath) return '';
    const first = activeCoords[0];
    const last = activeCoords[activeCoords.length - 1];
    return `${linePath} L ${last.x.toFixed(1)} ${BASE_Y} L ${first.x.toFixed(1)} ${BASE_Y} Z`;
  });

  const inspectedCoord = $derived.by<PlotCoord | null>(() => {
    if (hoveredIdx !== null && coords[hoveredIdx] && !coords[hoveredIdx].point.isFuture) {
      return coords[hoveredIdx];
    }
    return null;
  });

  const peakSeconds = $derived(
    activeCoords.reduce((mx, c) => Math.max(mx, c.point.seconds), 0)
  );
  const avgSeconds = $derived.by(() => {
    if (activeCoords.length === 0) return 0;
    const sum = activeCoords.reduce((acc, c) => acc + c.point.seconds, 0);
    return Math.round(sum / activeCoords.length);
  });

  function formatUsageDuration(totalSecs: number, compact = false): string {
    const s = Math.max(0, Math.floor(totalSecs));
    if (s === 0) return compact ? '0m' : '0m 00s';
    const hrs = Math.floor(s / 3600);
    const mins = Math.floor((s % 3600) / 60);
    const remSecs = s % 60;
    if (hrs >= 100) {
      return `${hrs}h ${String(mins).padStart(2, '0')}m`;
    }
    if (hrs > 0) {
      return `${hrs}h ${String(mins).padStart(2, '0')}m`;
    }
    if (mins > 0) {
      return compact ? `${mins}m` : `${mins}m ${String(remSecs).padStart(2, '0')}s`;
    }
    return `${remSecs}s`;
  }

  function formatRelativePlayedAt(ts: number): string {
    if (!ts) return '';
    const diffMs = Date.now() - ts;
    if (diffMs < 60_000) return 'Just now';
    const mins = Math.floor(diffMs / 60_000);
    if (mins < 60) return `${mins}m ago`;
    const hrs = Math.floor(mins / 60);
    if (hrs < 24) return `${hrs}h ago`;
    const days = Math.floor(hrs / 24);
    if (days === 1) return 'Yesterday';
    if (days < 7) return `${days}d ago`;
    const d = new Date(ts);
    return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  }

  function handleChartPointer(clientX: number) {
    if (!chartSvgEl || activeCoords.length === 0) return;
    const rect = chartSvgEl.getBoundingClientRect();
    if (rect.width <= 0) return;
    const relX = ((clientX - rect.left) / rect.width) * SVG_W;
    let best: PlotCoord | null = null;
    let bestDist = Infinity;
    for (const c of activeCoords) {
      const dist = Math.abs(c.x - relX);
      if (dist < bestDist) {
        bestDist = dist;
        best = c;
      }
    }
    hoveredIdx = best ? best.idx : null;
  }

  async function refreshAccountHistory() {
    if (manualSyncing) return;
    manualSyncing = true;
    try {
      await Promise.allSettled([
        socialStore.syncHistoryNow(true),
        googleAuthStore.status.signed_in ? googleAuthStore.syncNow(true) : Promise.resolve(),
      ]);
      navigationStore.showToastNotification('History synced', 1500, 'accent');
    } finally {
      manualSyncing = false;
    }
  }
</script>

<div
  class="flex-1 h-full overflow-y-auto px-4 md:px-10 pt-2 md:pt-8 select-none"
  style="padding-bottom: var(--exp-scroll-pb, 8rem);"
>
  <div class="w-full max-w-3xl mx-auto flex flex-col gap-6">
    <!-- Minimal Header Bar -->
    <div class="flex items-center justify-between gap-3">
      <button
        type="button"
        onclick={() => navigationStore.recordTab('settings')}
        class="inline-flex items-center gap-2 text-xs font-medium text-neutral-400 hover:text-white transition-colors cursor-pointer py-1.5 pr-3 -ml-1 active:scale-95"
      >
        <svg class="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
          <polyline points="15 18 9 12 15 6"></polyline>
        </svg>
        <span>Settings</span>
      </button>

      <div class="flex items-center gap-1.5 flex-wrap justify-end">
        <button
          type="button"
          onclick={openWeeklyRecapCard}
          class="inline-flex items-center gap-1.5 text-[11px] font-medium px-2.5 py-1 rounded-full bg-accent/15 hover:bg-accent/25 text-accent transition-all cursor-pointer active:scale-95"
          title="Share Weekly Recap story card"
        >
          <svg class="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M4 12v8a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-8"></path>
            <polyline points="16 6 12 2 8 6"></polyline>
            <line x1="12" y1="2" x2="12" y2="15"></line>
          </svg>
          <span>Recap</span>
        </button>

        <button
          type="button"
          onclick={openReceiptCard}
          class="inline-flex items-center gap-1.5 text-[11px] font-medium px-2.5 py-1 rounded-full bg-white/[0.06] hover:bg-white/[0.11] text-neutral-200 hover:text-white transition-all cursor-pointer active:scale-95"
          title="Share top tracks receipt card"
        >
          <svg class="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M4 2v20l3-2 3 2 2-2 2 2 3-2 3 2V2l-3 2-3-2-2 2-2-2-3 2-3-2z"></path>
            <line x1="8" y1="9" x2="16" y2="9"></line>
            <line x1="8" y1="13" x2="16" y2="13"></line>
          </svg>
          <span>Receipt</span>
        </button>

        <button
          type="button"
          onclick={refreshAccountHistory}
          disabled={manualSyncing}
          class="inline-flex items-center gap-1.5 text-[11px] font-medium px-2.5 py-1 rounded-full bg-white/[0.04] hover:bg-white/[0.08] text-neutral-400 hover:text-white transition-all cursor-pointer active:scale-95 disabled:opacity-60"
          title="Sync usage and song history across your devices"
        >
          <svg
            class="w-3.5 h-3.5 {manualSyncing ? 'animate-spin text-accent' : 'text-accent'}"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="2.2"
            stroke-linecap="round"
            stroke-linejoin="round"
          >
            <polyline points="23 4 23 10 17 10"></polyline>
            <polyline points="1 20 1 14 7 14"></polyline>
            <path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15"></path>
          </svg>
          <span class="hidden sm:inline">
            {#if manualSyncing}
              Syncing…
            {:else if googleAuthStore.status.signed_in}
              Account Synced
            {:else}
              Cloud Sync
            {/if}
          </span>
        </button>
      </div>
    </div>

    <!-- Top Switchable Metric Header (All Time · This Week · This Month) -->
    <div class="flex flex-col gap-4">
      <div class="grid grid-cols-3 gap-2 sm:gap-3">
        {#each rangeOptions as opt (opt.id)}
          {@const isActive = selectedRange === opt.id}
          <button
            type="button"
            onclick={() => {
              selectedRange = opt.id;
              hoveredIdx = null;
            }}
            class="group relative flex flex-col items-start px-3.5 py-3 rounded-2xl transition-all duration-200 cursor-pointer text-left active:scale-[0.98] {isActive
              ? 'bg-[#15151c]'
              : 'bg-[#0b0b0e] hover:bg-[#111115]'}"
          >
            <span
              class="text-[11px] uppercase tracking-wider font-semibold transition-colors {isActive
                ? 'text-accent'
                : 'text-neutral-500 group-hover:text-neutral-300'}"
            >
              {opt.label}
            </span>
            <span
              class="mt-1 text-base sm:text-xl font-bold tracking-tight tabular-nums transition-colors {isActive
                ? 'text-white'
                : 'text-neutral-400 group-hover:text-white'}"
            >
              {formatUsageDuration(opt.seconds, true)}
            </span>
            {#if isActive}
              <span
                class="absolute bottom-0 left-3.5 right-3.5 h-[2px] rounded-full bg-accent opacity-90"
              ></span>
            {/if}
          </button>
        {/each}
      </div>

      <!-- Hero Active Usage Stat + Interactive Vector Chart -->
      <div class="relative rounded-3xl bg-[#0b0b0e] px-4 sm:px-6 pt-5 pb-4 overflow-hidden">
        <div class="flex items-end justify-between gap-4 mb-3">
          <div class="flex flex-col">
            <span class="text-xs font-medium text-neutral-500">
              {inspectedCoord ? inspectedCoord.point.fullLabel : `${activeOption.label} Listening`}
            </span>
            <span class="text-3xl sm:text-4xl font-bold tracking-tight text-white tabular-nums mt-0.5">
              {formatUsageDuration(inspectedCoord ? inspectedCoord.point.seconds : activeOption.seconds)}
            </span>
          </div>

          <div class="flex items-center gap-4 text-right shrink-0">
            <div class="flex flex-col">
              <span class="text-[10px] uppercase tracking-wider text-neutral-500 font-semibold">Today</span>
              <span class="text-xs sm:text-sm font-semibold text-neutral-200 tabular-nums">
                {formatUsageDuration(summary.todaySeconds, true)}
              </span>
            </div>
            <div class="flex flex-col">
              <span class="text-[10px] uppercase tracking-wider text-neutral-500 font-semibold">
                {selectedRange === 'all' && chartPoints.length > 35 ? 'Avg / Pt' : 'Peak Day'}
              </span>
              <span class="text-xs sm:text-sm font-semibold text-accent tabular-nums">
                {formatUsageDuration(
                  selectedRange === 'all' && chartPoints.length > 35 ? avgSeconds : peakSeconds,
                  true
                )}
              </span>
            </div>
          </div>
        </div>

        <!-- Smooth Interactive SVG Area Graph -->
        <div class="w-full touch-pan-y">
          <svg
            bind:this={chartSvgEl}
            viewBox="0 0 {SVG_W} {SVG_H}"
            class="w-full h-44 sm:h-52 overflow-visible cursor-crosshair"
            role="img"
            aria-label="App listening usage chart"
            onpointerdown={(e) => handleChartPointer(e.clientX)}
            onpointermove={(e) => handleChartPointer(e.clientX)}
            onpointerleave={() => (hoveredIdx = null)}
          >
            <defs>
              <linearGradient id="vibesUsageFill" x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stop-color="var(--accent-color, #e11d48)" stop-opacity="0.34" />
                <stop offset="75%" stop-color="var(--accent-color, #e11d48)" stop-opacity="0.06" />
                <stop offset="100%" stop-color="var(--accent-color, #e11d48)" stop-opacity="0" />
              </linearGradient>
            </defs>

            <!-- Subtle Horizontal Guide Hairlines (Top & Mid) -->
            <line
              x1={PAD_L}
              y1={PAD_T}
              x2={SVG_W - PAD_R}
              y2={PAD_T}
              stroke="rgba(255,255,255,0.05)"
              stroke-dasharray="3 5"
              stroke-width="1"
            />
            <line
              x1={PAD_L}
              y1={PAD_T + PLOT_H / 2}
              x2={SVG_W - PAD_R}
              y2={PAD_T + PLOT_H / 2}
              stroke="rgba(255,255,255,0.04)"
              stroke-dasharray="3 5"
              stroke-width="1"
            />
            <line
              x1={PAD_L}
              y1={BASE_Y}
              x2={SVG_W - PAD_R}
              y2={BASE_Y}
              stroke="rgba(255,255,255,0.08)"
              stroke-width="1"
            />

            <!-- Subtle vertical tick bars for multi-point density -->
            {#each activeCoords as c (c.point.key)}
              {@const barH = Math.max(0, BASE_Y - c.y)}
              {#if barH > 2}
                <line
                  x1={c.x}
                  y1={BASE_Y}
                  x2={c.x}
                  y2={c.y}
                  stroke={inspectedCoord?.idx === c.idx ? 'var(--accent-color, #e11d48)' : 'rgba(255,255,255,0.07)'}
                  stroke-width={coords.length <= 12 ? 3.5 : 2}
                  stroke-linecap="round"
                  opacity={inspectedCoord?.idx === c.idx ? 0.5 : 0.65}
                />
              {/if}
            {/each}

            <!-- Soft Area Fill -->
            {#if areaPath}
              <path d={areaPath} fill="url(#vibesUsageFill)" />
            {/if}

            <!-- Main Accent Line -->
            {#if linePath}
              <path
                d={linePath}
                fill="none"
                stroke="var(--accent-color, #e11d48)"
                stroke-width="2.5"
                stroke-linecap="round"
                stroke-linejoin="round"
              />
            {/if}

            <!-- Active Today Pulse & Non-Zero Point Dots -->
            {#each activeCoords as c (c.point.key)}
              {#if c.point.isToday || inspectedCoord?.idx === c.idx}
                <circle
                  cx={c.x}
                  cy={c.y}
                  r={inspectedCoord?.idx === c.idx ? 8 : 6}
                  fill="var(--accent-color, #e11d48)"
                  opacity="0.22"
                />
                <circle
                  cx={c.x}
                  cy={c.y}
                  r="4"
                  fill="#0b0b0e"
                  stroke="var(--accent-color, #e11d48)"
                  stroke-width="2.4"
                />
              {:else if activeCoords.length <= 14 && c.point.seconds > 0}
                <circle
                  cx={c.x}
                  cy={c.y}
                  r="2.4"
                  fill="var(--accent-color, #e11d48)"
                  opacity="0.75"
                />
              {/if}
            {/each}

            <!-- X-Axis Clean Labels -->
            {#each coords as c (c.point.key)}
              {#if c.point.label}
                <text
                  x={c.x}
                  y={SVG_H - 6}
                  text-anchor={c.idx === 0 ? 'start' : c.idx === coords.length - 1 ? 'end' : 'middle'}
                  font-size="10.5"
                  font-weight={c.point.isToday ? '700' : '500'}
                  fill={c.point.isToday
                    ? 'var(--accent-color, #e11d48)'
                    : c.point.isFuture
                      ? 'rgba(255,255,255,0.22)'
                      : 'rgba(255,255,255,0.48)'}
                >
                  {c.point.label}
                </text>
              {/if}
            {/each}
          </svg>
        </div>
      </div>
    </div>

    <!-- Last 100 Played Songs Section -->
    <div class="flex flex-col gap-2 pt-1">
      <div class="flex items-center justify-between px-1 pb-1">
        <div class="flex items-baseline gap-2.5">
          <h2 class="text-base sm:text-lg font-bold text-white tracking-tight">Recently Played</h2>
          <span class="text-xs font-medium text-neutral-500 tabular-nums">
            {recentHistory.length} / 100
          </span>
        </div>
        {#if recentHistory.length > 0}
          <button
            type="button"
            onclick={() =>
              player.play(
                recentSongs[0],
                { type: 'history', title: 'Recently Played', songs: recentSongs },
                0
              )
            }
            class="text-xs font-semibold text-accent hover:opacity-85 transition-opacity cursor-pointer active:scale-95"
          >
            Play Recent
          </button>
        {/if}
      </div>

      {#if recentHistory.length === 0}
        <div class="py-12 flex flex-col items-center justify-center text-center gap-2 rounded-2xl bg-[#0b0b0e] px-6">
          <svg class="w-8 h-8 text-neutral-600" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6">
            <circle cx="12" cy="12" r="10"></circle>
            <polyline points="12 6 12 12 16 14"></polyline>
          </svg>
          <p class="text-sm font-medium text-neutral-300">No listening history yet</p>
          <p class="text-xs text-neutral-500 max-w-xs">
            Every song you play appears here and syncs automatically across your devices.
          </p>
        </div>
      {:else if isMobile()}
        <div class="flex flex-col gap-1">
          {#each recentHistory as item, i (item.song.id)}
            {@const isCurrent = player.currentSong?.id === item.song.id}
            <div
              use:popItem
              use:songContextMenu={item.song}
              class="pop-item group flex items-center gap-3.5 py-2 px-2 rounded-xl hover:bg-white/[0.04] active:bg-white/[0.07] transition-colors cursor-pointer"
              onclick={() =>
                player.play(
                  item.song,
                  { type: 'history', title: 'Recently Played', songs: recentSongs },
                  i
                )
              }
              role="button"
              tabindex="0"
              onkeydown={(e) =>
                e.key === 'Enter' &&
                player.play(
                  item.song,
                  { type: 'history', title: 'Recently Played', songs: recentSongs },
                  i
                )
              }
            >
              <div class="relative w-12 h-12 rounded-xl overflow-hidden bg-neutral-900 shrink-0">
                <TrackImage
                  src={item.song.thumb}
                  alt={item.song.title}
                  class="w-full h-full object-cover"
                />
                {#if isCurrent && player.isPlaying}
                  <div class="absolute inset-0 bg-black/55 flex items-center justify-center">
                    <PlayingEqualizer isPlaying={player.isPlaying} />
                  </div>
                {/if}
              </div>

              <div class="flex-1 min-w-0">
                <p class="text-[14px] font-semibold truncate {isCurrent ? 'text-accent' : 'text-white'}">
                  {item.song.title}
                </p>
                <div class="flex items-center gap-1.5 text-xs text-neutral-400 truncate mt-0.5">
                  <span class="truncate">{item.song.artist}</span>
                  {#if item.playedAt}
                    <span class="text-neutral-600 shrink-0">·</span>
                    <span class="text-neutral-500 shrink-0">{formatRelativePlayedAt(item.playedAt)}</span>
                  {/if}
                </div>
              </div>

              {#if item.playCount > 1}
                <span class="px-1.5 py-0.5 rounded-md bg-white/[0.05] text-[10px] font-semibold text-neutral-400 tabular-nums shrink-0">
                  {item.playCount}×
                </span>
              {/if}

              {#if item.song.duration}
                <span class="text-[11px] font-mono text-neutral-500 shrink-0">
                  {item.song.duration}
                </span>
              {/if}

              <button
                type="button"
                onclick={(e) => {
                  e.stopPropagation();
                  songContextMenuStore.open(item.song, { x: e.clientX, y: e.clientY, isTouch: true });
                }}
                class="p-2 text-neutral-500 hover:text-white active:scale-90 transition-all shrink-0"
                title="Track options"
                aria-label="Track options"
              >
                <svg class="w-4 h-4" viewBox="0 0 24 24" fill="currentColor">
                  <circle cx="12" cy="5" r="2" />
                  <circle cx="12" cy="12" r="2" />
                  <circle cx="12" cy="19" r="2" />
                </svg>
              </button>
            </div>
          {/each}
        </div>
      {:else}
        <div class="flex flex-col gap-0.5">
          {#each recentHistory as item, i (item.song.id)}
            {@const isCurrent = player.currentSong?.id === item.song.id}
            <div
              use:popItem
              use:songContextMenu={item.song}
              class="pop-item group flex items-center gap-3.5 px-3 py-2 rounded-xl hover:bg-white/[0.04] transition-colors cursor-pointer"
              onclick={() =>
                player.play(
                  item.song,
                  { type: 'history', title: 'Recently Played', songs: recentSongs },
                  i
                )
              }
              role="button"
              tabindex="0"
              onkeydown={(e) =>
                e.key === 'Enter' &&
                player.play(
                  item.song,
                  { type: 'history', title: 'Recently Played', songs: recentSongs },
                  i
                )
              }
            >
              <span class="w-6 flex items-center justify-end text-xs font-mono tabular-nums text-neutral-600 shrink-0">
                {#if isCurrent && player.isPlaying}
                  <PlayingEqualizer isPlaying={player.isPlaying} />
                {:else}
                  {i + 1}
                {/if}
              </span>

              <div class="relative w-10 h-10 rounded-lg overflow-hidden bg-neutral-900 shrink-0">
                <TrackImage
                  src={item.song.thumb}
                  alt={item.song.title}
                  class="w-full h-full object-cover"
                />
              </div>

              <div class="flex-1 min-w-0">
                <p class="text-sm font-medium truncate {isCurrent ? 'text-accent' : 'text-white'}">
                  {item.song.title}
                </p>
                <p class="text-xs text-neutral-400 truncate">{item.song.artist}</p>
              </div>

              {#if item.playCount > 1}
                <span class="px-2 py-0.5 rounded-md bg-white/[0.05] text-[11px] font-medium text-neutral-400 tabular-nums shrink-0">
                  {item.playCount} plays
                </span>
              {/if}

              {#if item.playedAt}
                <span class="text-xs text-neutral-500 w-20 text-right shrink-0">
                  {formatRelativePlayedAt(item.playedAt)}
                </span>
              {/if}

              <span class="text-xs font-mono text-neutral-500 w-12 text-right shrink-0">
                {item.song.duration || '--:--'}
              </span>

              <button
                type="button"
                onclick={(e) => {
                  e.stopPropagation();
                  songContextMenuStore.open(item.song, { x: e.clientX, y: e.clientY, isTouch: false });
                }}
                class="p-1.5 text-neutral-500 hover:text-white opacity-0 group-hover:opacity-100 transition-opacity shrink-0"
                title="Track options"
                aria-label="Track options"
              >
                <svg class="w-4 h-4" viewBox="0 0 24 24" fill="currentColor">
                  <circle cx="12" cy="5" r="2" />
                  <circle cx="12" cy="12" r="2" />
                  <circle cx="12" cy="19" r="2" />
                </svg>
              </button>
            </div>
          {/each}
        </div>
      {/if}
    </div>
  </div>
</div>

<ShareCardModal
  open={shareOpen}
  title={shareTitle}
  filename={shareFilename}
  blob={shareBlob}
  isGenerating={shareGenerating}
  onClose={() => {
    shareOpen = false;
  }}
/>
