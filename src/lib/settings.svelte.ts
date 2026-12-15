import { invoke } from '@tauri-apps/api/core';

export type AccentTheme = 'blue' | 'white' | 'red' | 'pink' | 'purple' | 'violet' | 'rose' | 'emerald' | 'amber' | 'cyan';
export type AudioQuality = 'auto' | 'low' | 'standard' | 'high';
export type VideoQuality = 'auto' | 'off' | '360p' | '480p' | '720p' | '1080p';
export type BgPattern = 'none' | 'dots' | 'stripes' | 'grid' | 'grain';
export type RoomCardTheme = 'obsidian' | 'aurora' | 'neon' | 'frost' | 'ember';

export interface ThemeOption {
  id: AccentTheme;
  name: string;
  bg: string;
  contrast: string;
}

export const THEMES: ThemeOption[] = [
  { id: 'blue', name: 'Blue', bg: '#3b82f6', contrast: '#ffffff' },
  { id: 'white', name: 'White', bg: '#ffffff', contrast: '#000000' },
  { id: 'red', name: 'Red', bg: '#ef4444', contrast: '#ffffff' },
  { id: 'pink', name: 'Pink', bg: '#ec4899', contrast: '#ffffff' },
  { id: 'purple', name: 'Purple', bg: '#a855f7', contrast: '#ffffff' },
];

export const AUDIO_QUALITY_OPTIONS: Array<{ id: AudioQuality; label: string; hint: string }> = [
  { id: 'auto', label: 'Auto', hint: 'Best available adaptive stream' },
  { id: 'low', label: '64k', hint: 'Data saver audio' },
  { id: 'standard', label: '128k', hint: 'Balanced standard audio' },
  { id: 'high', label: '256k', hint: 'Highest quality available' },
];

export const VIDEO_QUALITY_OPTIONS: Array<{ id: VideoQuality; label: string }> = [
  { id: 'off', label: 'Off' },
  { id: 'auto', label: 'Auto' },
  { id: '360p', label: '360p' },
  { id: '480p', label: '480p' },
  { id: '720p', label: '720p' },
  { id: '1080p', label: '1080p' },
];

function hasTauri(): boolean {
  return typeof window !== 'undefined' && Boolean((window as any).__TAURI_INTERNALS__);
}

class SettingsState {
  autoSave = $state<boolean>(true);
  showSettings = $state<boolean>(false);
  accentTheme = $state<AccentTheme>('white');
  experimentalUi = $state<boolean>(false);
  audioQuality = $state<AudioQuality>('auto');
  videoQuality = $state<VideoQuality>('auto');
  bgPattern = $state<BgPattern>('none');
  roomCardTheme = $state<RoomCardTheme>('obsidian');
  discordRpcEnabled = $state<boolean>(true);
  discordClientId = $state<string>('');
  discordStatusText = $state<string>('');

  constructor() {
    if (typeof window !== 'undefined') {
      try {
        const storedAutoSave = localStorage.getItem('vibes_auto_save');
        if (storedAutoSave !== null) {
          this.autoSave = storedAutoSave === 'true';
        }

        const storedTheme = localStorage.getItem('vibes_accent_theme') as AccentTheme | null;
        if (storedTheme && THEMES.some((t) => t.id === storedTheme)) {
          this.accentTheme = storedTheme;
        }
        this.applyTheme(this.accentTheme);

        const storedExp = localStorage.getItem('vibes_experimental_ui');
        if (storedExp !== null) {
          this.experimentalUi = storedExp === 'true';
        }
        this.applyExperimentalUi(this.experimentalUi);

        const storedAudio = localStorage.getItem('vibes_audio_quality') as AudioQuality | null;
        if (storedAudio && ['auto', 'low', 'standard', 'high'].includes(storedAudio)) {
          this.audioQuality = storedAudio;
        }

        const storedVideo = localStorage.getItem('vibes_video_quality') as VideoQuality | null;
        if (storedVideo && ['auto', 'off', '360p', '480p', '720p', '1080p'].includes(storedVideo)) {
          this.videoQuality = storedVideo;
        }

        const storedPattern = localStorage.getItem('vibes_bg_pattern') as BgPattern | null;
        if (storedPattern && ['none', 'dots', 'stripes', 'grid', 'grain'].includes(storedPattern)) {
          this.bgPattern = storedPattern;
        }
        this.applyBgPattern(this.bgPattern);

        const storedCard = localStorage.getItem('vibes_room_card_theme') as RoomCardTheme | null;
        if (storedCard && ['obsidian', 'aurora', 'neon', 'frost', 'ember'].includes(storedCard)) {
          this.roomCardTheme = storedCard;
        }

        const storedRpc = localStorage.getItem('vibes_discord_rpc');
        if (storedRpc !== null) {
          this.discordRpcEnabled = storedRpc === 'true';
        }

        const storedClientId = localStorage.getItem('vibes_discord_client_id');
        if (storedClientId !== null) {
          this.discordClientId = storedClientId;
        }

        this.syncMediaQualityToBackend();
      } catch (_) {}
    }
  }

  private syncMediaQualityToBackend() {
    if (!hasTauri()) return;
    void invoke('set_media_quality', {
      audioQuality: this.audioQuality,
      videoQuality: this.videoQuality,
    }).catch(() => {});
  }

  setAudioQuality(quality: AudioQuality) {
    this.audioQuality = quality;
    if (typeof window !== 'undefined') {
      localStorage.setItem('vibes_audio_quality', quality);
    }
    this.syncMediaQualityToBackend();
  }

  setVideoQuality(quality: VideoQuality) {
    this.videoQuality = quality;
    if (typeof window !== 'undefined') {
      localStorage.setItem('vibes_video_quality', quality);
      window.dispatchEvent(new CustomEvent('vibes:video-quality-changed', { detail: quality }));
    }
    this.syncMediaQualityToBackend();
  }

  setBgPattern(pattern: BgPattern) {
    this.bgPattern = pattern;
    if (typeof window !== 'undefined') {
      localStorage.setItem('vibes_bg_pattern', pattern);
    }
    this.applyBgPattern(pattern);
  }

  private applyBgPattern(pattern: BgPattern) {
    if (typeof document !== 'undefined') {
      if (pattern === 'none') {
        document.documentElement.removeAttribute('data-bg-pattern');
      } else {
        document.documentElement.setAttribute('data-bg-pattern', pattern);
      }
    }
  }

  setRoomCardTheme(theme: RoomCardTheme) {
    this.roomCardTheme = theme;
    if (typeof window !== 'undefined') {
      localStorage.setItem('vibes_room_card_theme', theme);
    }
  }

  setDiscordRpcEnabled(val: boolean) {
    this.discordRpcEnabled = val;
    if (typeof window !== 'undefined') {
      localStorage.setItem('vibes_discord_rpc', String(val));
      window.dispatchEvent(new CustomEvent('vibes:discord-rpc-changed'));
    }
    if (!val && hasTauri()) {
      void invoke('discord_clear_presence').catch(() => {});
    }
  }

  setDiscordClientId(id: string) {
    const clean = id.replace(/[^\d]/g, '').slice(0, 22);
    this.discordClientId = clean;
    if (typeof window !== 'undefined') {
      localStorage.setItem('vibes_discord_client_id', clean);
      window.dispatchEvent(new CustomEvent('vibes:discord-rpc-changed'));
    }
  }

  setExperimentalUi(val: boolean) {
    this.experimentalUi = val;
    if (typeof window !== 'undefined') {
      localStorage.setItem('vibes_experimental_ui', String(this.experimentalUi));
      this.applyExperimentalUi(this.experimentalUi);
    }
  }

  toggleExperimentalUi() {
    this.setExperimentalUi(!this.experimentalUi);
  }

  private applyExperimentalUi(val: boolean) {
    if (typeof document !== 'undefined') {
      if (val) {
        document.documentElement.setAttribute('data-experimental-ui', 'true');
      } else {
        document.documentElement.removeAttribute('data-experimental-ui');
      }
    }
  }

  setAutoSave(val: boolean) {
    this.autoSave = val;
    if (typeof window !== 'undefined') {
      localStorage.setItem('vibes_auto_save', String(this.autoSave));
    }
  }

  toggleAutoSave() {
    this.setAutoSave(!this.autoSave);
  }

  setAccentTheme(theme: AccentTheme) {
    this.accentTheme = theme;
    if (typeof window !== 'undefined') {
      localStorage.setItem('vibes_accent_theme', theme);
      this.applyTheme(theme);
    }
  }

  private applyTheme(theme: AccentTheme) {
    if (typeof document !== 'undefined') {
      document.documentElement.setAttribute('data-accent', theme);
    }
  }
}

export const settings = new SettingsState();
