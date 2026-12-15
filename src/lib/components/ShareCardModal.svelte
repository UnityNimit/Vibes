<script lang="ts">
  import { onDestroy } from 'svelte';
  import { navigationStore } from '../navigationStore.svelte';
  import { copyCardImage, saveCardPng, shareOrDownloadCard } from '../shareCards';

  interface Props {
    open: boolean;
    title: string;
    filename: string;
    blob: Blob | null;
    isGenerating?: boolean;
    onClose: () => void;
  }

  let { open, title, filename, blob, isGenerating = false, onClose }: Props = $props();

  let previewUrl = $state<string | null>(null);
  let isBusy = $state(false);

  $effect(() => {
    const nextBlob = open ? blob : null;
    if (previewUrl) {
      URL.revokeObjectURL(previewUrl);
      previewUrl = null;
    }
    if (nextBlob) {
      previewUrl = URL.createObjectURL(nextBlob);
    }
  });

  onDestroy(() => {
    if (previewUrl) URL.revokeObjectURL(previewUrl);
  });

  async function handleShare() {
    if (!blob || isBusy) return;
    isBusy = true;
    try {
      const outcome = await shareOrDownloadCard(blob, filename, title);
      if (outcome === 'downloaded') {
        navigationStore.showToastNotification('Saved 9:16 PNG card', 1600, 'accent');
      } else if (outcome === 'failed') {
        navigationStore.showToastNotification('Could not share card', 1500, 'error');
      }
    } finally {
      isBusy = false;
    }
  }

  async function handleSave() {
    if (!blob || isBusy) return;
    isBusy = true;
    try {
      const ok = await saveCardPng(blob, filename);
      navigationStore.showToastNotification(
        ok ? 'Card saved' : 'Could not save card',
        1500,
        ok ? 'accent' : 'error'
      );
    } finally {
      isBusy = false;
    }
  }

  async function handleCopy() {
    if (!blob || isBusy) return;
    isBusy = true;
    try {
      const ok = await copyCardImage(blob);
      navigationStore.showToastNotification(
        ok ? 'Card copied to clipboard' : 'Copy not supported here — use Save',
        1600,
        ok ? 'accent' : 'neutral'
      );
    } finally {
      isBusy = false;
    }
  }
</script>

{#if open}
  <!-- svelte-ignore a11y_click_events_have_key_events -->
  <!-- svelte-ignore a11y_no_static_element_interactions -->
  <div
    class="fixed inset-0 z-[120] bg-black/85 backdrop-blur-2xl flex items-center justify-center p-4 sm:p-6"
    onclick={onClose}
  >
    <div
      class="w-full max-w-sm rounded-3xl vibes-squircle bg-[#0e0e12] p-4 flex flex-col gap-3.5 shadow-[0_32px_90px_rgba(0,0,0,0.85)]"
      onclick={(e) => e.stopPropagation()}
    >
      <div class="flex items-center justify-between gap-3 px-1">
        <div class="flex flex-col min-w-0">
          <span class="text-sm font-semibold text-white truncate">{title}</span>
          <span class="text-[11px] text-neutral-400">9:16 Story Card</span>
        </div>
        <button
          type="button"
          onclick={onClose}
          class="w-8 h-8 rounded-full bg-white/[0.08] hover:bg-white/[0.15] text-neutral-300 hover:text-white flex items-center justify-center transition-all cursor-pointer active:scale-95"
          aria-label="Close share card"
        >
          <svg class="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2.4">
            <path stroke-linecap="round" stroke-linejoin="round" d="M6 18L18 6M6 6l12 12" />
          </svg>
        </button>
      </div>

      <div class="w-full aspect-[9/16] max-h-[60vh] rounded-2xl vibes-squircle overflow-hidden bg-[#070709] flex items-center justify-center mx-auto">
        {#if isGenerating}
          <div class="flex flex-col items-center gap-3 text-neutral-400">
            <div class="w-7 h-7 border-2 border-accent border-t-transparent rounded-full animate-spin"></div>
            <span class="text-xs font-medium">Rendering card…</span>
          </div>
        {:else if previewUrl}
          <img
            src={previewUrl}
            alt={title}
            class="w-full h-full object-contain select-none"
          />
        {:else}
          <span class="text-xs text-neutral-500">Could not generate card</span>
        {/if}
      </div>

      <div class="flex items-center gap-2">
        <button
          type="button"
          onclick={handleShare}
          disabled={!blob || isGenerating || isBusy}
          class="flex-1 h-10 rounded-xl vibes-squircle bg-accent text-black font-semibold text-xs sm:text-sm hover:opacity-90 active:scale-[0.98] disabled:opacity-45 transition-all cursor-pointer"
        >
          Share
        </button>
        <button
          type="button"
          onclick={handleSave}
          disabled={!blob || isGenerating || isBusy}
          class="h-10 px-4 rounded-xl vibes-squircle bg-white/[0.09] hover:bg-white/[0.15] text-white font-medium text-xs sm:text-sm active:scale-[0.98] disabled:opacity-45 transition-all cursor-pointer"
        >
          Save
        </button>
        <button
          type="button"
          onclick={handleCopy}
          disabled={!blob || isGenerating || isBusy}
          class="h-10 px-3.5 rounded-xl vibes-squircle bg-white/[0.09] hover:bg-white/[0.15] text-neutral-200 hover:text-white active:scale-[0.98] disabled:opacity-45 transition-all cursor-pointer"
          title="Copy image"
          aria-label="Copy image"
        >
          <svg class="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2">
            <path stroke-linecap="round" stroke-linejoin="round" d="M8 16H6a2 2 0 01-2-2V6a2 2 0 012-2h8a2 2 0 012 2v2m-6 12h8a2 2 0 002-2v-8a2 2 0 00-2-2h-8a2 2 0 00-2 2v8a2 2 0 002 2z" />
          </svg>
        </button>
      </div>
    </div>
  </div>
{/if}
