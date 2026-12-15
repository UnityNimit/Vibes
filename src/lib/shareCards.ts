import type { Song } from './types';
import { cleanArtistName, parseDurationToSeconds } from './utils';

export type ShareCardKind = 'weekly' | 'receipt' | 'match' | 'lyric';

export interface WeeklyRecapCardInput {
  userName: string;
  accentHex: string;
  weekSeconds: number;
  monthSeconds: number;
  activeDays: number;
  dailyBars: Array<{ label: string; seconds: number }>;
  topArtist: string;
  topSong: Song | null;
  vibeTag: string;
}

export interface ReceiptCardInput {
  userName: string;
  accentHex: string;
  rangeLabel: string;
  tracks: Array<{ song: Song; playCount: number; durationSec: number }>;
  totalSeconds: number;
}

export interface TasteMatchCardInput {
  selfName: string;
  selfAvatar?: string;
  friendName: string;
  friendAvatar?: string;
  accentHex: string;
  percent: number;
  sharedArtists: string[];
  sharedCount: number;
}

export interface LyricCardInput {
  lyricText: string;
  song: Song;
  accentHex: string;
}

const W = 1080;
const H = 1920;

function parseHex(hex: string): { r: number; g: number; b: number } {
  const clean = (hex || '#ffffff').trim().replace('#', '');
  const full = clean.length === 3 ? clean.split('').map((c) => c + c).join('') : clean.padEnd(6, 'f');
  const r = parseInt(full.slice(0, 2), 16);
  const g = parseInt(full.slice(2, 4), 16);
  const b = parseInt(full.slice(4, 6), 16);
  return {
    r: Number.isFinite(r) ? r : 168,
    g: Number.isFinite(g) ? g : 85,
    b: Number.isFinite(b) ? b : 247,
  };
}

function rgba(hex: string, alpha: number): string {
  const { r, g, b } = parseHex(hex);
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

function roundRectPath(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  radius: number
) {
  const r = Math.min(radius, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

function wrapText(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxWidth: number,
  maxLines: number
): string[] {
  const words = (text || '').trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return [];
  const lines: string[] = [];
  let current = words[0];
  for (let i = 1; i < words.length; i++) {
    const candidate = `${current} ${words[i]}`;
    if (ctx.measureText(candidate).width <= maxWidth) {
      current = candidate;
    } else {
      lines.push(current);
      if (lines.length === maxLines - 1) {
        let rest = words.slice(i).join(' ');
        while (rest.length > 1 && ctx.measureText(`${rest}…`).width > maxWidth) {
          rest = rest.slice(0, -1).trimEnd();
        }
        lines.push(words.length > i ? `${rest}${rest.length < words.slice(i).join(' ').length ? '…' : ''}` : rest);
        return lines;
      }
      current = words[i];
    }
  }
  lines.push(current);
  return lines.slice(0, maxLines);
}

function truncateText(ctx: CanvasRenderingContext2D, text: string, maxWidth: number): string {
  const s = (text || '').trim();
  if (!s) return '';
  if (ctx.measureText(s).width <= maxWidth) return s;
  let out = s;
  while (out.length > 1 && ctx.measureText(`${out}…`).width > maxWidth) {
    out = out.slice(0, -1).trimEnd();
  }
  return `${out}…`;
}

function formatDurationReadable(totalSec: number): string {
  const s = Math.max(0, Math.floor(totalSec));
  const hrs = Math.floor(s / 3600);
  const mins = Math.floor((s % 3600) / 60);
  if (hrs > 0) return `${hrs}h ${String(mins).padStart(2, '0')}m`;
  if (mins > 0) return `${mins}m`;
  return `${s}s`;
}

function formatMMSS(totalSec: number): string {
  const s = Math.max(0, Math.floor(totalSec));
  const mins = Math.floor(s / 60);
  const rem = s % 60;
  return `${mins}:${String(rem).padStart(2, '0')}`;
}

function loadCorsImage(url?: string | null): Promise<HTMLImageElement | null> {
  const clean = (url || '').trim();
  if (!clean || (!clean.startsWith('http://') && !clean.startsWith('https://') && !clean.startsWith('data:'))) {
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    const timer = setTimeout(() => resolve(null), 5000);
    img.onload = () => {
      clearTimeout(timer);
      resolve(img.naturalWidth > 0 ? img : null);
    };
    img.onerror = () => {
      clearTimeout(timer);
      resolve(null);
    };
    img.src = clean;
  });
}

function drawCoverImage(
  ctx: CanvasRenderingContext2D,
  img: HTMLImageElement,
  x: number,
  y: number,
  w: number,
  h: number
) {
  const scale = Math.max(w / img.naturalWidth, h / img.naturalHeight);
  const sw = img.naturalWidth * scale;
  const sh = img.naturalHeight * scale;
  const sx = x + (w - sw) / 2;
  const sy = y + (h - sh) / 2;
  ctx.drawImage(img, sx, sy, sw, sh);
}

function drawVibesMark(ctx: CanvasRenderingContext2D, accentHex: string, centerY = 1780) {
  ctx.save();
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';

  // Tiny geometric waveform icon
  const barHeights = [12, 22, 30, 20, 12];
  const barW = 5;
  const gap = 6;
  const totalW = barHeights.length * barW + (barHeights.length - 1) * gap;
  const startX = W / 2 - totalW / 2;
  ctx.fillStyle = rgba(accentHex, 0.92);
  barHeights.forEach((bh, idx) => {
    roundRectPath(ctx, startX + idx * (barW + gap), centerY - 46 - bh / 2, barW, bh, 3);
    ctx.fill();
  });

  ctx.font = '700 32px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
  ctx.fillStyle = '#ffffff';
  ctx.fillText('VIBES', W / 2, centerY);

  ctx.font = '500 22px ui-monospace, SFMono-Regular, Menlo, monospace';
  ctx.fillStyle = 'rgba(255,255,255,0.45)';
  ctx.fillText('vibes-social.vibes-music.workers.dev', W / 2, centerY + 38);
  ctx.restore();
}

function drawAmbientBase(ctx: CanvasRenderingContext2D, accentHex: string) {
  ctx.fillStyle = '#050507';
  ctx.fillRect(0, 0, W, H);

  const g1 = ctx.createRadialGradient(W * 0.2, H * 0.14, 40, W * 0.2, H * 0.14, 780);
  g1.addColorStop(0, rgba(accentHex, 0.38));
  g1.addColorStop(1, 'rgba(5,5,7,0)');
  ctx.fillStyle = g1;
  ctx.fillRect(0, 0, W, H);

  const g2 = ctx.createRadialGradient(W * 0.85, H * 0.78, 40, W * 0.85, H * 0.78, 720);
  g2.addColorStop(0, rgba(accentHex, 0.2));
  g2.addColorStop(1, 'rgba(5,5,7,0)');
  ctx.fillStyle = g2;
  ctx.fillRect(0, 0, W, H);
}

function canvasToBlob(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise((resolve, reject) => {
    try {
      canvas.toBlob((blob) => {
        if (blob) resolve(blob);
        else reject(new Error('Failed to encode share card'));
      }, 'image/png');
    } catch (e) {
      reject(e);
    }
  });
}

function drawMonogramBox(
  ctx: CanvasRenderingContext2D,
  label: string,
  x: number,
  y: number,
  size: number,
  radius: number,
  accentHex: string
) {
  ctx.save();
  roundRectPath(ctx, x, y, size, size, radius);
  const grad = ctx.createLinearGradient(x, y, x + size, y + size);
  grad.addColorStop(0, rgba(accentHex, 0.45));
  grad.addColorStop(1, '#121218');
  ctx.fillStyle = grad;
  ctx.fill();
  ctx.font = `700 ${Math.round(size * 0.4)}px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif`;
  ctx.fillStyle = '#ffffff';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText((label || 'V').slice(0, 1).toUpperCase(), x + size / 2, y + size / 2 + 2);
  ctx.restore();
}

export async function renderWeeklyRecapCard(input: WeeklyRecapCardInput): Promise<Blob> {
  const art = input.topSong?.thumb ? await loadCorsImage(input.topSong.thumb) : null;

  const paint = (useArt: boolean): HTMLCanvasElement => {
    const canvas = document.createElement('canvas');
    canvas.width = W;
    canvas.height = H;
    const ctx = canvas.getContext('2d')!;
    const accent = input.accentHex === '#ffffff' ? '#a855f7' : input.accentHex;

    drawAmbientBase(ctx, accent);

    // Subtle top pill
    roundRectPath(ctx, 84, 96, 280, 56, 28);
    ctx.fillStyle = 'rgba(255,255,255,0.08)';
    ctx.fill();
    ctx.font = '600 22px ui-monospace, SFMono-Regular, Menlo, monospace';
    ctx.fillStyle = 'rgba(255,255,255,0.88)';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('WEEKLY RECAP', 224, 125);

    // Vibe pill on right
    ctx.font = '600 22px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
    const vibeW = Math.min(360, ctx.measureText(input.vibeTag.toUpperCase()).width + 52);
    roundRectPath(ctx, W - 84 - vibeW, 96, vibeW, 56, 28);
    ctx.fillStyle = rgba(accent, 0.24);
    ctx.fill();
    ctx.fillStyle = '#ffffff';
    ctx.fillText(input.vibeTag.toUpperCase(), W - 84 - vibeW / 2, 125);

    // User name + Headline time
    ctx.textAlign = 'left';
    ctx.font = '600 34px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
    ctx.fillStyle = 'rgba(255,255,255,0.62)';
    ctx.fillText(truncateText(ctx, `${input.userName || 'Listener'} listened for`, W - 168), 84, 240);

    ctx.font = '800 132px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
    ctx.fillStyle = '#ffffff';
    ctx.fillText(formatDurationReadable(input.weekSeconds), 80, 368);

    ctx.font = '500 28px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
    ctx.fillStyle = 'rgba(255,255,255,0.52)';
    ctx.fillText(
      `This week  ·  ${formatDurationReadable(input.monthSeconds)} this month  ·  ${input.activeDays} active days`,
      84,
      440
    );

    // Weekly Bar Chart Card
    roundRectPath(ctx, 84, 510, W - 168, 360, 44);
    ctx.fillStyle = 'rgba(255,255,255,0.05)';
    ctx.fill();

    const bars = input.dailyBars.slice(0, 7);
    const maxSec = Math.max(60, ...bars.map((b) => b.seconds));
    const chartLeft = 148;
    const chartRight = W - 148;
    const slotW = (chartRight - chartLeft) / Math.max(1, bars.length);
    const barW = Math.min(76, slotW * 0.62);
    const barBottom = 774;
    const barMaxH = 190;

    bars.forEach((b, i) => {
      const cx = chartLeft + i * slotW + slotW / 2;
      const ratio = Math.min(1, Math.max(0.06, b.seconds / maxSec));
      const bh = Math.round(ratio * barMaxH);
      const bx = cx - barW / 2;
      const by = barBottom - bh;

      roundRectPath(ctx, bx, by, barW, bh, 20);
      const g = ctx.createLinearGradient(0, by, 0, barBottom);
      g.addColorStop(0, b.seconds > 0 ? accent : 'rgba(255,255,255,0.12)');
      g.addColorStop(1, b.seconds > 0 ? rgba(accent, 0.35) : 'rgba(255,255,255,0.05)');
      ctx.fillStyle = g;
      ctx.fill();

      ctx.font = '600 24px ui-monospace, SFMono-Regular, Menlo, monospace';
      ctx.fillStyle = 'rgba(255,255,255,0.55)';
      ctx.textAlign = 'center';
      ctx.fillText(b.label, cx, 824);
    });

    // Top Song Squircle Feature Card
    roundRectPath(ctx, 84, 930, W - 168, 440, 48);
    ctx.fillStyle = 'rgba(255,255,255,0.06)';
    ctx.fill();

    const artSize = 310;
    const artX = 136;
    const artY = 995;
    if (useArt && art) {
      ctx.save();
      roundRectPath(ctx, artX, artY, artSize, artSize, 52);
      ctx.clip();
      drawCoverImage(ctx, art, artX, artY, artSize, artSize);
      ctx.restore();
    } else {
      drawMonogramBox(ctx, input.topSong?.title || 'V', artX, artY, artSize, 52, accent);
    }

    ctx.textAlign = 'left';
    ctx.font = '600 22px ui-monospace, SFMono-Regular, Menlo, monospace';
    ctx.fillStyle = accent;
    ctx.fillText('TOP TRACK', 494, 1068);

    ctx.font = '800 46px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
    ctx.fillStyle = '#ffffff';
    const titleLines = wrapText(ctx, input.topSong?.title || 'Keep Listening', 450, 2);
    titleLines.forEach((line, idx) => {
      ctx.fillText(line, 494, 1138 + idx * 58);
    });

    ctx.font = '500 32px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
    ctx.fillStyle = 'rgba(255,255,255,0.68)';
    const songArtist = input.topSong
      ? cleanArtistName(input.topSong.artist, input.topSong.title, input.topSong.album)
      : 'Start playing on Vibes';
    ctx.fillText(truncateText(ctx, songArtist, 450), 494, 1265);

    // Top Artist Tile
    roundRectPath(ctx, 84, 1420, W - 168, 220, 44);
    ctx.fillStyle = rgba(accent, 0.14);
    ctx.fill();
    ctx.font = '600 22px ui-monospace, SFMono-Regular, Menlo, monospace';
    ctx.fillStyle = 'rgba(255,255,255,0.6)';
    ctx.fillText('OBSESSED WITH', 136, 1495);
    ctx.font = '800 58px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
    ctx.fillStyle = '#ffffff';
    ctx.fillText(truncateText(ctx, input.topArtist || 'Your Sound', W - 272), 136, 1572);

    drawVibesMark(ctx, accent, 1786);
    return canvas;
  };

  try {
    return await canvasToBlob(paint(true));
  } catch {
    return await canvasToBlob(paint(false));
  }
}

export async function renderReceiptCard(input: ReceiptCardInput): Promise<Blob> {
  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext('2d')!;
  const accent = input.accentHex === '#ffffff' ? '#a855f7' : input.accentHex;

  drawAmbientBase(ctx, accent);

  // Dark-glass thermal receipt sheet
  const rx = 110;
  const ry = 128;
  const rw = W - 220;
  const rh = 1520;
  roundRectPath(ctx, rx, ry, rw, rh, 48);
  const paper = ctx.createLinearGradient(0, ry, 0, ry + rh);
  paper.addColorStop(0, '#f7f4ee');
  paper.addColorStop(1, '#ebe6dc');
  ctx.fillStyle = paper;
  ctx.fill();

  ctx.fillStyle = '#111114';
  ctx.textAlign = 'center';
  ctx.font = '900 58px ui-monospace, SFMono-Regular, Menlo, monospace';
  ctx.fillText('VIBESIFY', W / 2, ry + 104);

  ctx.font = '600 24px ui-monospace, SFMono-Regular, Menlo, monospace';
  ctx.fillStyle = 'rgba(17,17,20,0.62)';
  ctx.fillText(`${input.rangeLabel.toUpperCase()} RECEIPT`, W / 2, ry + 150);

  const now = new Date();
  const dateStr = now.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
  const orderNum = String(1000 + (Math.floor(input.totalSeconds) % 8999));

  ctx.textAlign = 'left';
  ctx.font = '500 22px ui-monospace, SFMono-Regular, Menlo, monospace';
  ctx.fillStyle = 'rgba(17,17,20,0.75)';
  ctx.fillText(`ORDER #${orderNum}  ·  ${truncateText(ctx, (input.userName || 'GUEST').toUpperCase(), 380)}`, rx + 64, ry + 224);
  ctx.textAlign = 'right';
  ctx.fillText(dateStr.toUpperCase(), rx + rw - 64, ry + 224);

  // Dashed tear line
  ctx.save();
  ctx.strokeStyle = 'rgba(17,17,20,0.28)';
  ctx.lineWidth = 3;
  ctx.setLineDash([12, 10]);
  ctx.beginPath();
  ctx.moveTo(rx + 64, ry + 260);
  ctx.lineTo(rx + rw - 64, ry + 260);
  ctx.stroke();
  ctx.restore();

  // Columns
  ctx.font = '700 20px ui-monospace, SFMono-Regular, Menlo, monospace';
  ctx.fillStyle = 'rgba(17,17,20,0.5)';
  ctx.textAlign = 'left';
  ctx.fillText('QTY  ITEM', rx + 64, ry + 306);
  ctx.textAlign = 'right';
  ctx.fillText('TIME', rx + rw - 64, ry + 306);

  const rows = input.tracks.slice(0, 10);
  let y = ry + 372;
  rows.forEach((item, idx) => {
    const qty = `${String(idx + 1).padStart(2, '0')}`;
    const title = truncateText(ctx, item.song.title, 460);
    const artist = truncateText(
      ctx,
      cleanArtistName(item.song.artist, item.song.title, item.song.album),
      460
    );
    const dur = formatMMSS(item.durationSec || parseDurationToSeconds(item.song.duration || ''));

    ctx.textAlign = 'left';
    ctx.font = '700 26px ui-monospace, SFMono-Regular, Menlo, monospace';
    ctx.fillStyle = '#111114';
    ctx.fillText(qty, rx + 64, y);
    ctx.fillText(title, rx + 132, y);

    ctx.font = '500 21px ui-monospace, SFMono-Regular, Menlo, monospace';
    ctx.fillStyle = 'rgba(17,17,20,0.55)';
    ctx.fillText(`${artist}${item.playCount > 1 ? ` · ×${item.playCount}` : ''}`, rx + 132, y + 30);

    ctx.textAlign = 'right';
    ctx.font = '600 24px ui-monospace, SFMono-Regular, Menlo, monospace';
    ctx.fillStyle = '#111114';
    ctx.fillText(dur, rx + rw - 64, y + 8);
    y += 88;
  });

  if (rows.length === 0) {
    ctx.textAlign = 'center';
    ctx.font = '600 28px ui-monospace, SFMono-Regular, Menlo, monospace';
    ctx.fillStyle = 'rgba(17,17,20,0.5)';
    ctx.fillText('PLAY SONGS TO PRINT RECEIPT', W / 2, ry + 560);
  }

  // Footer divider
  const fy = ry + 1264;
  ctx.save();
  ctx.strokeStyle = 'rgba(17,17,20,0.28)';
  ctx.lineWidth = 3;
  ctx.setLineDash([12, 10]);
  ctx.beginPath();
  ctx.moveTo(rx + 64, fy);
  ctx.lineTo(rx + rw - 64, fy);
  ctx.stroke();
  ctx.restore();

  ctx.textAlign = 'left';
  ctx.font = '700 26px ui-monospace, SFMono-Regular, Menlo, monospace';
  ctx.fillStyle = '#111114';
  ctx.fillText(`TOTAL (${rows.length} TRACKS)`, rx + 64, fy + 58);
  ctx.textAlign = 'right';
  ctx.fillText(formatDurationReadable(input.totalSeconds), rx + rw - 64, fy + 58);

  // Decorative barcode
  const bcX = W / 2 - 220;
  const bcY = fy + 106;
  ctx.fillStyle = '#111114';
  let cx = bcX;
  let seed = Math.max(17, Math.floor(input.totalSeconds) + rows.length * 31);
  while (cx < bcX + 440) {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    const bw = 3 + (seed % 8);
    const gap = 3 + ((seed >> 4) % 6);
    if (cx + bw <= bcX + 440) {
      ctx.fillRect(cx, bcY, bw, 76);
    }
    cx += bw + gap;
  }

  ctx.textAlign = 'center';
  ctx.font = '600 20px ui-monospace, SFMono-Regular, Menlo, monospace';
  ctx.fillStyle = 'rgba(17,17,20,0.52)';
  ctx.fillText('NO ADS · JUST VIBES', W / 2, fy + 216);

  drawVibesMark(ctx, accent, 1788);
  return await canvasToBlob(canvas);
}

export async function renderTasteMatchCard(input: TasteMatchCardInput): Promise<Blob> {
  const [selfImg, friendImg] = await Promise.all([
    loadCorsImage(input.selfAvatar),
    loadCorsImage(input.friendAvatar),
  ]);

  const paint = (useImgs: boolean): HTMLCanvasElement => {
    const canvas = document.createElement('canvas');
    canvas.width = W;
    canvas.height = H;
    const ctx = canvas.getContext('2d')!;
    const accent = input.accentHex === '#ffffff' ? '#a855f7' : input.accentHex;

    drawAmbientBase(ctx, accent);

    // Top badge
    roundRectPath(ctx, W / 2 - 175, 118, 350, 56, 28);
    ctx.fillStyle = 'rgba(255,255,255,0.08)';
    ctx.fill();
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.font = '600 22px ui-monospace, SFMono-Regular, Menlo, monospace';
    ctx.fillStyle = '#ffffff';
    ctx.fillText('TASTE MATCH', W / 2, 147);

    // Overlapping avatars
    const avSize = 230;
    const cy = 430;
    const leftX = W / 2 - avSize + 36;
    const rightX = W / 2 - 36;

    const drawAvatar = (img: HTMLImageElement | null, label: string, x: number) => {
      ctx.save();
      ctx.beginPath();
      ctx.arc(x + avSize / 2, cy, avSize / 2 + 10, 0, Math.PI * 2);
      ctx.fillStyle = '#050507';
      ctx.fill();
      ctx.beginPath();
      ctx.arc(x + avSize / 2, cy, avSize / 2, 0, Math.PI * 2);
      ctx.clip();
      if (useImgs && img) {
        drawCoverImage(ctx, img, x, cy - avSize / 2, avSize, avSize);
      } else {
        drawMonogramBox(ctx, label, x, cy - avSize / 2, avSize, avSize / 2, accent);
      }
      ctx.restore();
    };

    drawAvatar(selfImg, input.selfName, leftX);
    drawAvatar(friendImg, input.friendName, rightX);

    ctx.font = '700 36px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
    ctx.fillStyle = '#ffffff';
    ctx.fillText(truncateText(ctx, `${input.selfName}  ×  ${input.friendName}`, W - 140), W / 2, 620);

    // Big Match Ring
    const ringY = 980;
    const ringR = 235;
    ctx.beginPath();
    ctx.arc(W / 2, ringY, ringR, 0, Math.PI * 2);
    ctx.strokeStyle = 'rgba(255,255,255,0.09)';
    ctx.lineWidth = 34;
    ctx.stroke();

    const sweep = (Math.min(100, Math.max(0, input.percent)) / 100) * Math.PI * 2;
    ctx.beginPath();
    ctx.arc(W / 2, ringY, ringR, -Math.PI / 2, -Math.PI / 2 + sweep);
    ctx.strokeStyle = accent;
    ctx.lineCap = 'round';
    ctx.lineWidth = 34;
    ctx.stroke();

    ctx.font = '900 132px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
    ctx.fillStyle = '#ffffff';
    ctx.fillText(`${input.percent}%`, W / 2, ringY - 8);

    ctx.font = '600 26px ui-monospace, SFMono-Regular, Menlo, monospace';
    ctx.fillStyle = rgba(accent, 0.95);
    const vibeLabel =
      input.percent >= 85
        ? 'MUSIC SOULMATES'
        : input.percent >= 65
          ? 'ELITE OVERLAP'
          : input.percent >= 45
            ? 'SOLID WAVELENGTH'
            : 'OPPOSITE VIBES';
    ctx.fillText(vibeLabel, W / 2, ringY + 78);

    // Shared Artists pills
    roundRectPath(ctx, 96, 1306, W - 192, 310, 46);
    ctx.fillStyle = 'rgba(255,255,255,0.06)';
    ctx.fill();

    ctx.font = '600 22px ui-monospace, SFMono-Regular, Menlo, monospace';
    ctx.fillStyle = 'rgba(255,255,255,0.58)';
    ctx.fillText(
      input.sharedCount > 0 ? `SHARED ARTISTS (${input.sharedCount})` : 'START A JAM TO SYNC TASTE',
      W / 2,
      1384
    );

    const artists = input.sharedArtists.slice(0, 3);
    ctx.font = '700 40px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
    ctx.fillStyle = '#ffffff';
    if (artists.length > 0) {
      ctx.fillText(truncateText(ctx, artists.join('  ·  '), W - 260), W / 2, 1480);
    } else {
      ctx.fillStyle = 'rgba(255,255,255,0.75)';
      ctx.fillText('Discover each other on Vibes', W / 2, 1480);
    }

    drawVibesMark(ctx, accent, 1784);
    return canvas;
  };

  try {
    return await canvasToBlob(paint(true));
  } catch {
    return await canvasToBlob(paint(false));
  }
}

export async function renderLyricCard(input: LyricCardInput): Promise<Blob> {
  const art = input.song?.thumb ? await loadCorsImage(input.song.thumb) : null;

  const paint = (useArt: boolean): HTMLCanvasElement => {
    const canvas = document.createElement('canvas');
    canvas.width = W;
    canvas.height = H;
    const ctx = canvas.getContext('2d')!;
    const accent = input.accentHex === '#ffffff' ? '#a855f7' : input.accentHex;

    if (useArt && art) {
      ctx.save();
      ctx.filter = 'blur(42px) saturate(1.45) brightness(0.42)';
      drawCoverImage(ctx, art, -80, -80, W + 160, H + 160);
      ctx.restore();
      ctx.fillStyle = 'rgba(5,5,8,0.48)';
      ctx.fillRect(0, 0, W, H);
    } else {
      drawAmbientBase(ctx, accent);
    }

    // Center frosted squircle card
    const cx = 86;
    const cy = 420;
    const cw = W - 172;
    const ch = 1020;
    roundRectPath(ctx, cx, cy, cw, ch, 64);
    ctx.fillStyle = 'rgba(18,18,24,0.78)';
    ctx.fill();

    // Mini song header inside card
    const artSize = 132;
    if (useArt && art) {
      ctx.save();
      roundRectPath(ctx, cx + 68, cy + 72, artSize, artSize, 28);
      ctx.clip();
      drawCoverImage(ctx, art, cx + 68, cy + 72, artSize, artSize);
      ctx.restore();
    } else {
      drawMonogramBox(ctx, input.song.title, cx + 68, cy + 72, artSize, 28, accent);
    }

    const artist = cleanArtistName(input.song.artist, input.song.title, input.song.album);
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.font = '800 38px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
    ctx.fillStyle = '#ffffff';
    ctx.fillText(truncateText(ctx, input.song.title, cw - 270), cx + 230, cy + 118);

    ctx.font = '500 29px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
    ctx.fillStyle = 'rgba(255,255,255,0.68)';
    ctx.fillText(truncateText(ctx, artist, cw - 270), cx + 230, cy + 166);

    // Big Lyric Quote
    const cleanQuote = (input.lyricText || '').trim().replace(/^["“]|["”]$/g, '');
    ctx.font = '800 72px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
    const lines = wrapText(ctx, `“${cleanQuote}”`, cw - 136, 7);
    const lineH = 92;
    const blockH = lines.length * lineH;
    let ly = cy + 280 + Math.max(0, (560 - blockH) / 2);

    ctx.fillStyle = '#ffffff';
    lines.forEach((line) => {
      ctx.fillText(line, cx + 68, ly);
      ly += lineH;
    });

    // Subtle footer inside card
    ctx.font = '600 24px ui-monospace, SFMono-Regular, Menlo, monospace';
    ctx.fillStyle = rgba(accent, 0.9);
    ctx.fillText('NOW ON VIBES', cx + 68, cy + ch - 76);

    drawVibesMark(ctx, accent, 1784);
    return canvas;
  };

  try {
    return await canvasToBlob(paint(true));
  } catch {
    return await canvasToBlob(paint(false));
  }
}

function blobToBase64Data(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => {
      const result = String(reader.result || '');
      const comma = result.indexOf(',');
      resolve(comma >= 0 ? result.slice(comma + 1) : result);
    };
    reader.onerror = () => reject(reader.error || new Error('Failed to read image'));
    reader.readAsDataURL(blob);
  });
}

export async function shareOrDownloadCard(
  blob: Blob,
  filename: string,
  title: string
): Promise<'shared' | 'downloaded' | 'failed'> {
  if (typeof window === 'undefined') return 'failed';

  // 1) Native Android share sheet via FileProvider bridge
  const bridge = (window as any).AndroidMediaNotification;
  if (bridge && typeof bridge.shareImageBase64 === 'function') {
    try {
      const b64 = await blobToBase64Data(blob);
      const ok = Boolean(bridge.shareImageBase64(b64, title));
      if (ok) return 'shared';
    } catch (e) {
      console.warn('[ShareCards] native share fallback:', e);
    }
  }

  // 2) Web Share API with PNG File
  try {
    const file = new File([blob], filename, { type: 'image/png' });
    if (navigator.canShare?.({ files: [file] }) && typeof navigator.share === 'function') {
      await navigator.share({ files: [file], title });
      return 'shared';
    }
  } catch (e: any) {
    if (e?.name === 'AbortError') return 'shared';
  }

  // 3) Direct PNG Download fallback
  try {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
    return 'downloaded';
  } catch {
    return 'failed';
  }
}

export async function saveCardPng(blob: Blob, filename: string): Promise<boolean> {
  try {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
    return true;
  } catch {
    return false;
  }
}

export async function copyCardImage(blob: Blob): Promise<boolean> {
  try {
    if (typeof ClipboardItem === 'undefined' || !navigator.clipboard?.write) return false;
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
    return true;
  } catch {
    return false;
  }
}
