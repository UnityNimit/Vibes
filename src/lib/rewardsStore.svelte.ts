import { socialStore } from './socialStore.svelte';
import { settings, type BgPattern, type RoomCardTheme } from './settings.svelte';

const SENT_INVITES_KEY = 'vibes_sent_invites_count_v1';

export interface PatternRewardDef {
  id: BgPattern;
  label: string;
  requiredFriends: number;
  allowSentInvite: boolean;
}

export interface RoomCardRewardDef {
  id: RoomCardTheme;
  label: string;
  requiredFriends: number;
  allowSentInvite: boolean;
  previewClass: string;
}

export const BG_PATTERN_REWARDS: PatternRewardDef[] = [
  { id: 'none', label: 'Pure Black', requiredFriends: 0, allowSentInvite: false },
  { id: 'dots', label: 'Micro Dots', requiredFriends: 1, allowSentInvite: true },
  { id: 'stripes', label: 'Stripes', requiredFriends: 1, allowSentInvite: true },
  { id: 'grid', label: 'Fine Grid', requiredFriends: 2, allowSentInvite: false },
  { id: 'grain', label: 'Soft Grain', requiredFriends: 3, allowSentInvite: false },
];

export const ROOM_CARD_REWARDS: RoomCardRewardDef[] = [
  {
    id: 'obsidian',
    label: 'Obsidian',
    requiredFriends: 0,
    allowSentInvite: false,
    previewClass: 'bg-[#0e0e11]',
  },
  {
    id: 'aurora',
    label: 'Aurora',
    requiredFriends: 1,
    allowSentInvite: true,
    previewClass: 'vibes-room-card-aurora',
  },
  {
    id: 'neon',
    label: 'Neon Pulse',
    requiredFriends: 1,
    allowSentInvite: true,
    previewClass: 'vibes-room-card-neon',
  },
  {
    id: 'frost',
    label: 'Liquid Frost',
    requiredFriends: 2,
    allowSentInvite: false,
    previewClass: 'vibes-room-card-frost',
  },
  {
    id: 'ember',
    label: 'Vinyl Ember',
    requiredFriends: 3,
    allowSentInvite: false,
    previewClass: 'vibes-room-card-ember',
  },
];

class RewardsStore {
  sentInviteCount = $state<number>(0);

  constructor() {
    if (typeof window !== 'undefined') {
      try {
        const stored = parseInt(localStorage.getItem(SENT_INVITES_KEY) || '0', 10);
        if (Number.isFinite(stored) && stored > 0) {
          this.sentInviteCount = stored;
        }
      } catch {
        // ignore
      }
    }
  }

  friendCount = $derived(socialStore.friends.length);
  unlockScore = $derived(Math.max(this.friendCount, this.sentInviteCount > 0 ? 1 : 0));

  recordInviteShared() {
    this.sentInviteCount += 1;
    if (typeof window !== 'undefined') {
      try {
        localStorage.setItem(SENT_INVITES_KEY, String(this.sentInviteCount));
      } catch {
        // ignore
      }
    }
  }

  isPatternUnlocked(pattern: BgPattern): boolean {
    const def = BG_PATTERN_REWARDS.find((p) => p.id === pattern);
    if (!def || def.requiredFriends <= 0) return true;
    if (this.friendCount >= def.requiredFriends) return true;
    if (def.allowSentInvite && this.sentInviteCount >= 1) return true;
    return false;
  }

  isRoomCardUnlocked(theme: RoomCardTheme): boolean {
    const def = ROOM_CARD_REWARDS.find((c) => c.id === theme);
    if (!def || def.requiredFriends <= 0) return true;
    if (this.friendCount >= def.requiredFriends) return true;
    if (def.allowSentInvite && this.sentInviteCount >= 1) return true;
    return false;
  }

  getRoomCardClass(theme: RoomCardTheme = settings.roomCardTheme): string {
    const safeTheme = this.isRoomCardUnlocked(theme) ? theme : 'obsidian';
    switch (safeTheme) {
      case 'aurora':
        return 'vibes-room-card-aurora';
      case 'neon':
        return 'vibes-room-card-neon';
      case 'frost':
        return 'vibes-room-card-frost';
      case 'ember':
        return 'vibes-room-card-ember';
      default:
        return 'bg-[#0e0e11]';
    }
  }

  getRequirementLabel(requiredFriends: number, allowSentInvite: boolean): string {
    if (requiredFriends <= 0) return 'Unlocked';
    if (allowSentInvite) return 'Invite 1 friend';
    return `${requiredFriends} friends`;
  }
}

export const rewardsStore = new RewardsStore();
