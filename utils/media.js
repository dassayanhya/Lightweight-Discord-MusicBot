const spotifyUrlInfo = require('spotify-url-info')(fetch);

const SPOTIFY_URL_REGEX =
  /^https?:\/\/open\.spotify\.com\/(?:intl-[a-z-]+\/)?(track|album|playlist)\/[a-zA-Z0-9]+/i;

const YOUTUBE_PLAYLIST_REGEX =
  /^(https?:\/\/)?(www\.|music\.|m\.)?youtube\.com\/(?:playlist\?.*list=|watch\?.*list=)/i;

const FFMPEG_FILTERS = Object.freeze({
  off: { label: 'Off', af: null },
  bassboost: { label: 'Bassboost', af: 'bass=g=10:f=110:w=0.6' },
  nightcore: { label: 'Nightcore', af: 'asetrate=48000*1.25,aresample=48000,atempo=1.0' },
  slowed: { label: 'Slowed + Reverb', af: 'asetrate=48000*0.85,aresample=48000,aecho=0.8:0.88:60:0.4' },
  '8d': { label: '8D Audio', af: 'apulsator=hz=0.125' },
  karaoke: { label: 'Karaoke', af: 'stereotools=mlev=0.015625' },
});

const MAX_PLAYLIST_ITEMS = 100;

/**
 * Parses a duration string like "3:45" or "1:02:03" into total seconds.
 * Returns 0 for LIVE or unparseable values.
 * @param {string | null | undefined} durationStr
 */
function parseDurationToSeconds(durationStr) {
  if (!durationStr || typeof durationStr !== 'string') return 0;
  const trimmed = durationStr.trim();
  if (!trimmed || /^live$/i.test(trimmed)) return 0;

  const parts = trimmed.split(':').map((p) => Number(p));
  if (parts.some((n) => !Number.isFinite(n) || n < 0)) return 0;

  if (parts.length === 2) return parts[0] * 60 + parts[1];
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  return 0;
}

/**
 * Formats seconds into "M:SS" or "H:MM:SS".
 * @param {number} totalSeconds
 */
function formatSeconds(totalSeconds) {
  const safe = Math.max(0, Math.floor(totalSeconds));
  const hrs = Math.floor(safe / 3600);
  const mins = Math.floor((safe % 3600) / 60);
  const secs = safe % 60;

  if (hrs > 0) {
    return `${hrs}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

/**
 * Formats a duration string ("5:32", "1:02:03", "LIVE") into human-readable words ("5m 32s").
 * @param {string | null | undefined} durationStr
 */
function formatDurationWords(durationStr) {
  const totalSec = parseDurationToSeconds(durationStr);
  if (totalSec <= 0) return 'LIVE';
  const hrs = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  if (hrs > 0) return `${hrs}h ${mins}m ${secs}s`;
  if (mins > 0) return `${mins}m ${secs}s`;
  return `${secs}s`;
}

/**
 * Parses a user-provided seek timestamp ("90", "1:30", "1:02:03") into seconds.
 * Returns null if invalid.
 * @param {string} input
 */
function parseSeekInput(input) {
  if (!input || typeof input !== 'string') return null;
  const trimmed = input.trim();
  if (!trimmed) return null;

  if (/^\d+$/.test(trimmed)) {
    const secs = Number(trimmed);
    return Number.isSafeInteger(secs) && secs >= 0 ? secs : null;
  }

  const match = trimmed.match(/^(?:(\d+):)?([0-5]?\d):([0-5]\d)$/);
  if (!match) return null;

  const hrs = match[1] ? Number(match[1]) : 0;
  const mins = Number(match[2]);
  const secs = Number(match[3]);
  return hrs * 3600 + mins * 60 + secs;
}

/**
 * Builds a compact text progress bar from elapsed milliseconds and duration string.
 * @param {number} elapsedMs
 * @param {string} durationStr
 * @param {number} barLength
 */
function buildProgressBar(elapsedMs, durationStr, barLength = 14) {
  const elapsedSec = Math.max(0, Math.floor(elapsedMs / 1000));
  const totalSec = parseDurationToSeconds(durationStr);

  if (totalSec <= 0) {
    return `LIVE • \`${formatSeconds(elapsedSec)}\``;
  }

  const clampedSec = Math.min(elapsedSec, totalSec);
  const ratio = Math.min(1, Math.max(0, clampedSec / totalSec));
  const knobIndex = Math.min(barLength - 1, Math.floor(ratio * barLength));

  let bar = '';
  for (let i = 0; i < barLength; i++) {
    bar += i === knobIndex ? '●' : '─';
  }

  return `\`${formatSeconds(clampedSec)}\` ${bar} \`${formatSeconds(totalSec)}\``;
}

/**
 * Formats a Spotify track object into "Artist - Title".
 * @param {any} track
 */
function formatSpotifyTrackQuery(track) {
  const name = track?.name || track?.title || '';
  let artists = '';

  if (Array.isArray(track?.artists) && track.artists.length > 0) {
    artists = track.artists
      .map((a) => (typeof a === 'string' ? a : a?.name))
      .filter(Boolean)
      .join(', ');
  } else if (typeof track?.artist === 'string') {
    artists = track.artist;
  }

  if (artists && name) return `${artists} - ${name}`;
  return name || artists || null;
}

/**
 * Scrapes track/album/playlist entries from an open.spotify.com URL using spotify-url-info (no API keys).
 * Returns lightweight lazy queue items to resolve on demand.
 * @param {string} url
 * @param {string} requestedBy
 * @param {string} requestedById
 */
async function fetchSpotifyItems(url, requestedBy, requestedById) {
  const tracks = await spotifyUrlInfo.getTracks(url);
  if (!Array.isArray(tracks) || tracks.length === 0) {
    const data = await spotifyUrlInfo.getData(url);
    const query = formatSpotifyTrackQuery(data);
    if (!query) return [];
    return [
      {
        title: query,
        searchQuery: query,
        duration: '...',
        thumbnail: null,
        requestedBy,
        requestedById,
        lazy: true,
      },
    ];
  }

  const items = [];
  for (const track of tracks.slice(0, MAX_PLAYLIST_ITEMS)) {
    const query = formatSpotifyTrackQuery(track);
    if (!query) continue;
    items.push({
      title: query,
      searchQuery: query,
      duration: '...',
      thumbnail: null,
      requestedBy,
      requestedById,
      lazy: true,
    });
  }
  return items;
}

/**
 * In-place Fisher-Yates shuffle.
 * @template T
 * @param {T[]} array
 */
function shuffleArray(array) {
  for (let i = array.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [array[i], array[j]] = [array[j], array[i]];
  }
  return array;
}

module.exports = {
  SPOTIFY_URL_REGEX,
  YOUTUBE_PLAYLIST_REGEX,
  FFMPEG_FILTERS,
  MAX_PLAYLIST_ITEMS,
  parseDurationToSeconds,
  formatSeconds,
  formatDurationWords,
  parseSeekInput,
  buildProgressBar,
  fetchSpotifyItems,
  shuffleArray,
};
