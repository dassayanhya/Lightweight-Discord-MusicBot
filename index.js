const fs = require('fs');
const { execFile, spawn } = require('child_process');
const ffmpegPath = require('ffmpeg-static');

// Ensure prism-media always resolves the bundled ffmpeg-static binary.
if (ffmpegPath && !process.env.FFMPEG_PATH) {
  process.env.FFMPEG_PATH = ffmpegPath;
}

const {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  Client,
  EmbedBuilder,
  Events,
  GatewayIntentBits,
  MessageFlags,
  SlashCommandBuilder,
} = require('discord.js');
const {
  AudioPlayerStatus,
  NoSubscriberBehavior,
  StreamType,
  VoiceConnectionStatus,
  createAudioPlayer,
  createAudioResource,
  entersState,
  joinVoiceChannel,
} = require('@discordjs/voice');
const { YouTube } = require('youtube-sr');

const config = require('./config.json');
const storage = require('./utils/storage');
const {
  FFMPEG_FILTERS,
  MAX_PLAYLIST_ITEMS,
  SPOTIFY_URL_REGEX,
  YOUTUBE_PLAYLIST_REGEX,
  fetchSpotifyItems,
  formatSeconds,
  parseDurationToSeconds,
  parseSeekInput,
  shuffleArray,
} = require('./utils/media');
const {
  ACCENT_DARK,
  ACCENT_ERROR,
  ACCENT_SUCCESS,
  applyButtonIcon,
  buildNowPlayingCard,
  buildQueuedCard,
  buildSessionEndedCard,
  buildTextCard,
  textIcon,
} = require('./utils/cards');
const {
  safeDelete,
  scheduleDelete,
  sendTemp,
  setNowPlayingMessage,
  cleanupOrphanedCards,
} = require('./utils/messageCleaner');

const MAX_HISTORY_SIZE =
  Number.isInteger(config.maxHistorySize) && config.maxHistorySize > 0
    ? config.maxHistorySize
    : 25;
const YT_DLP_PATH = config.ytDlpPath || 'yt-dlp';
const COOKIES_PATH = typeof config.cookiesPath === 'string' ? config.cookiesPath.trim() : '';
const EXTRA_YT_DLP_ARGS = Array.isArray(config.ytDlpArgs) ? config.ytDlpArgs : [];
const PREFER_SOUNDCLOUD = Boolean(config.preferSoundCloud);
const DEBUG = Boolean(config.debug);
const YOUTUBE_URL_REGEX =
  /^(https?:\/\/)?(www\.|music\.|m\.)?(youtube\.com\/(watch\?v=|shorts\/)|youtu\.be\/)[\w-]+/i;

const YOUTUBE_BLOCK_COOLDOWN_MS = 30 * 60 * 1000;
const YOUTUBE_BLOCK_REGEX =
  /HTTP Error 429|Too Many Requests|HTTP Error 403|Forbidden|SABR|Sign in to confirm/i;
let youtubeBlockedUntil = 0;

const EMPTY_VC_TIMEOUT_MS = 120_000;
const NOW_PLAYING_REFRESH_MS = 15_000;

function debugLog(scope, ...args) {
  if (!DEBUG) return;
  console.log(`[${new Date().toISOString()}] [DEBUG][${scope}]`, ...args);
}

const client = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates],
});

/** @type {Map<string, GuildQueue>} */
const queues = new Map();

/** @type {Map<string, { timer: NodeJS.Timeout, cancel: () => void }>} */
const autocompletePending = new Map();

/** @type {Map<string, { choices: Array<{ name: string, value: string }>, expiresAt: number }>} */
const autocompleteCache = new Map();
const AUTOCOMPLETE_DEBOUNCE_MS = 350;
const AUTOCOMPLETE_CACHE_TTL_MS = 30_000;
const AUTOCOMPLETE_MIN_CHARS = 3;

function getBotAvatarUrl() {
  return client.user?.displayAvatarURL({ extension: 'png', size: 256 }) || 'https://cdn.discordapp.com/embed/avatars/0.png';
}

// ---------------------------------------------------------------------------
// Slash Command Definitions
// ---------------------------------------------------------------------------

const filterChoices = Object.entries(FFMPEG_FILTERS).map(([value, cfg]) => ({
  name: cfg.label,
  value,
}));

const slashCommands = [
  new SlashCommandBuilder()
    .setName('play')
    .setDescription('Play a song or playlist from YouTube or Spotify')
    .addStringOption((opt) =>
      opt
        .setName('song')
        .setDescription('Song name, YouTube URL/playlist, or Spotify link')
        .setRequired(true)
        .setAutocomplete(true)
    ),
  new SlashCommandBuilder()
    .setName('queue')
    .setDescription('Show the current song, upcoming queue, and bot modes')
    .addIntegerOption((opt) =>
      opt
        .setName('page')
        .setDescription('Queue page number (10 tracks per page)')
        .setMinValue(1)
        .setRequired(false)
    ),
  new SlashCommandBuilder()
    .setName('skip')
    .setDescription('Skip the current song (or start a vote skip)'),
  new SlashCommandBuilder()
    .setName('stop')
    .setDescription('Stop playback, clear the queue, and disconnect'),
  new SlashCommandBuilder()
    .setName('clear')
    .setDescription('Clear all upcoming songs from the queue'),
  new SlashCommandBuilder()
    .setName('remove')
    .setDescription('Remove an upcoming song from the queue by position')
    .addIntegerOption((opt) =>
      opt
        .setName('position')
        .setDescription('1-based position in the upcoming queue')
        .setMinValue(1)
        .setRequired(true)
    ),
  new SlashCommandBuilder()
    .setName('filter')
    .setDescription('Apply an FFmpeg audio filter mid-track')
    .addStringOption((opt) =>
      opt
        .setName('mode')
        .setDescription('Audio filter preset')
        .setRequired(true)
        .addChoices(...filterChoices)
    ),
  new SlashCommandBuilder()
    .setName('seek')
    .setDescription('Seek to a timestamp in the current track (e.g. 90 or 1:30)')
    .addStringOption((opt) =>
      opt
        .setName('position')
        .setDescription('Target time in seconds or MM:SS / HH:MM:SS')
        .setRequired(true)
    ),
  new SlashCommandBuilder()
    .setName('favorite')
    .setDescription('Save the currently playing track to your personal favorites'),
  new SlashCommandBuilder()
    .setName('mixtape')
    .setDescription('Queue and shuffle your saved favorite tracks'),
  new SlashCommandBuilder()
    .setName('top')
    .setDescription('View or play the server top 10 most-played songs')
    .addBooleanOption((opt) =>
      opt
        .setName('play')
        .setDescription('Immediately queue the server top 10 tracks')
        .setRequired(false)
    ),
  new SlashCommandBuilder()
    .setName('autoplay')
    .setDescription('Toggle related-music autoplay when the queue ends'),
  new SlashCommandBuilder()
    .setName('247')
    .setDescription('Toggle 24/7 mode to stay connected in the voice channel'),
  new SlashCommandBuilder()
    .setName('debug')
    .setDescription('Show bot diagnostics, yt-dlp/FFmpeg status, and voice state'),
].map((cmd) => cmd.toJSON());

// ---------------------------------------------------------------------------
// Voice Channel Status & Helper Utilities
// ---------------------------------------------------------------------------

/**
 * Updates the Discord voice channel status via REST. Never throws.
 * @param {string | null} channelId
 * @param {string} statusText
 */
async function setVoiceStatus(channelId, statusText) {
  if (!channelId) return;
  try {
    await client.rest.put(`/channels/${channelId}/voice-status`, {
      body: { status: String(statusText || '').slice(0, 500) },
    });
  } catch (err) {
    if (err?.status !== 403 && err?.code !== 50013) {
      console.warn(`[voice-status] Failed for channel ${channelId}:`, err.message);
    }
  }
}

/**
 * Clears the Discord voice channel status.
 * @param {string | null} channelId
 */
async function clearVoiceStatus(channelId) {
  await setVoiceStatus(channelId, '');
}

/**
 * Counts human (non-bot) members currently in a voice channel.
 * @param {string} guildId
 * @param {string | null} channelId
 */
function getHumanVoiceCount(guildId, channelId) {
  if (!guildId || !channelId) return 0;
  const guild = client.guilds.cache.get(guildId);
  const channel = guild?.channels.cache.get(channelId);
  if (!channel || !channel.members) return 0;
  return channel.members.filter((m) => !m.user.bot).size;
}

/**
 * Cancels any pending empty-VC auto-disconnect timer on the queue.
 * @param {GuildQueue} queue
 */
function clearEmptyVcTimer(queue) {
  if (queue?.emptyVcTimer) {
    clearTimeout(queue.emptyVcTimer);
    queue.emptyVcTimer = null;
  }
}

/**
 * Starts a 2-minute empty-VC auto-disconnect timer if 24/7 mode is off.
 * @param {GuildQueue} queue
 */
function evaluateEmptyVcTimer(queue) {
  if (!queue || queue.isDestroying) return;
  const settings = storage.getGuildSettings(queue.guildId);
  if (settings.twentyFourSeven) {
    clearEmptyVcTimer(queue);
    return;
  }

  const humans = getHumanVoiceCount(queue.guildId, queue.voiceChannelId);
  if (humans > 0) {
    clearEmptyVcTimer(queue);
    return;
  }

  if (queue.emptyVcTimer) return;

  queue.emptyVcTimer = setTimeout(async () => {
    queue.emptyVcTimer = null;
    if (queue.isDestroying) return;
    const latestSettings = storage.getGuildSettings(queue.guildId);
    if (latestSettings.twentyFourSeven) return;
    if (getHumanVoiceCount(queue.guildId, queue.voiceChannelId) > 0) return;

    await showSessionEndedCard(queue);
    await notifyTextChannelCard(
      queue,
      ACCENT_DARK,
      'Left the voice channel after 2 minutes of inactivity (everyone left).'
    );
    await cleanupQueue(queue.guildId, { skipDisableNowPlaying: true });
  }, EMPTY_VC_TIMEOUT_MS);

  if (typeof queue.emptyVcTimer.unref === 'function') {
    queue.emptyVcTimer.unref();
  }
}

// ---------------------------------------------------------------------------
// Process & Queue Lifecycle Helpers
// ---------------------------------------------------------------------------

/**
 * Kills active yt-dlp and ffmpeg child processes on the guild queue to prevent leaks.
 * @param {GuildQueue} queue
 */
function killStreamProcesses(queue) {
  for (const key of ['ffmpegProcess', 'ytdlpProcess']) {
    const proc = queue?.[key];
    if (!proc) continue;
    queue[key] = null;
    proc._killedByBot = true;

    try {
      proc.stdin?.destroy();
      proc.stdout?.destroy();
      proc.stderr?.destroy();
      if (!proc.killed) {
        proc.kill();
      }
    } catch {
      // Process already exited.
    }
  }
}

/**
 * Records a video ID in the guild's bounded history Set.
 * @param {Set<string>} history
 * @param {string} videoId
 */
function recordHistory(history, videoId) {
  if (!videoId) return;
  if (history.has(videoId)) {
    history.delete(videoId);
  }
  history.add(videoId);

  while (history.size > MAX_HISTORY_SIZE) {
    const oldest = history.values().next().value;
    history.delete(oldest);
  }
}

/**
 * Extracts a minimal, low-RAM song object from a youtube-sr Video.
 * @param {import('youtube-sr').Video | any} video
 * @param {string} requestedBy
 * @param {string | null} requestedById
 */
function toSong(video, requestedBy = 'Autoplay', requestedById = null, isDirectYouTubeUrl = false) {
  const id = video.id;
  const url = video.url || (id ? `https://www.youtube.com/watch?v=${id}` : null);
  const author =
    video.channel?.name ||
    video.author?.name ||
    (typeof video.author === 'string' ? video.author : null) ||
    'YouTube';

  return {
    id,
    title: video.title || 'Unknown Title',
    author,
    url,
    duration: video.durationFormatted || 'LIVE',
    thumbnail: video.thumbnail?.url || null,
    requestedBy,
    requestedById,
    isDirectYouTubeUrl: Boolean(isDirectYouTubeUrl),
    lazy: false,
  };
}

/**
 * Lightweight fallback YouTube search when youtube-sr throws on malformed browseEndpoint cards.
 * @param {string} query
 * @param {number} limit
 */
async function fallbackYouTubeSearch(query, limit = 5) {
  const url = `https://www.youtube.com/results?search_query=${encodeURIComponent(query)}&sp=EgIQAQ%253D%253D`;
  const res = await fetch(url, {
    headers: {
      'User-Agent':
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      'Accept-Language': 'en-US,en;q=0.9',
    },
  });
  if (!res.ok) {
    throw new Error(`Fallback search HTTP ${res.status}`);
  }
  const html = await res.text();
  const marker = 'var ytInitialData = ';
  const start = html.indexOf(marker);
  if (start === -1) return [];
  const end = html.indexOf(';</script>', start);
  if (end === -1) return [];

  const data = JSON.parse(html.slice(start + marker.length, end));
  const sections =
    data?.contents?.twoColumnSearchResultsRenderer?.primaryContents
      ?.sectionListRenderer?.contents || [];

  const videos = [];
  for (const section of sections) {
    const items = section?.itemSectionRenderer?.contents || [];
    for (const item of items) {
      const vr = item?.videoRenderer;
      if (!vr?.videoId) continue;
      const title =
        vr.title?.runs?.map((r) => r.text).join('') ||
        vr.title?.simpleText ||
        'Unknown Title';
      const author =
        vr.ownerText?.runs?.map((r) => r.text).join('') ||
        vr.longBylineText?.runs?.[0]?.text ||
        'YouTube';
      const durationFormatted =
        vr.lengthText?.simpleText ||
        vr.lengthText?.runs?.map((r) => r.text).join('') ||
        'LIVE';
      const thumbs = vr.thumbnail?.thumbnails;
      videos.push({
        id: vr.videoId,
        title,
        channel: { name: author },
        url: `https://www.youtube.com/watch?v=${vr.videoId}`,
        durationFormatted,
        thumbnail: Array.isArray(thumbs) && thumbs.length ? { url: thumbs[thumbs.length - 1].url } : null,
      });
      if (videos.length >= limit) return videos;
    }
  }
  return videos;
}

/**
 * Searches YouTube videos using youtube-sr, falling back to safe HTML parsing on parser errors.
 * @param {string} query
 * @param {number} limit
 */
async function searchVideosSafe(query, limit = 5) {
  try {
    const results = await YouTube.search(query, { limit, type: 'video' });
    if (Array.isArray(results) && results.length > 0) {
      return results;
    }
  } catch (err) {
    debugLog('search', `youtube-sr failed ("${err.message}"), using fallback search`);
  }
  return fallbackYouTubeSearch(query, limit);
}

/**
 * Resolves a YouTube URL or search query into a single lightweight song object.
 * @param {string} query
 * @param {string} requestedBy
 * @param {string | null} requestedById
 */
async function resolveTrack(query, requestedBy, requestedById = null) {
  const trimmed = query.trim();
  if (!trimmed) return null;

  if (YOUTUBE_URL_REGEX.test(trimmed)) {
    try {
      const video = await YouTube.getVideo(trimmed);
      if (video && (video.id || video.url)) {
        return toSong(video, requestedBy, requestedById, true);
      }
    } catch {
      // Fall back to search below if getVideo fails on a specific URL format.
    }
  }

  const results = await searchVideosSafe(trimmed, 1);
  const video = results[0];
  if (!video || (!video.id && !video.url)) {
    return null;
  }
  return toSong(video, requestedBy, requestedById, false);
}

/**
 * Resolves a /play input into one or more queue items (supports YouTube, YouTube playlists, and Spotify links).
 * @param {string} query
 * @param {string} requestedBy
 * @param {string | null} requestedById
 */
async function resolvePlayInput(query, requestedBy, requestedById) {
  const trimmed = query.trim();
  if (!trimmed) return { items: [], sourceLabel: null };

  if (SPOTIFY_URL_REGEX.test(trimmed)) {
    const items = await fetchSpotifyItems(trimmed, requestedBy, requestedById);
    if (items.length === 0) return { items: [], sourceLabel: 'Spotify' };
    const firstResolved = await resolveTrack(items[0].searchQuery, requestedBy, requestedById);
    if (!firstResolved) {
      return { items: items.slice(1), sourceLabel: 'Spotify' };
    }
    return {
      items: [firstResolved, ...items.slice(1)],
      sourceLabel: items.length > 1 ? 'Spotify Playlist/Album' : 'Spotify',
    };
  }

  if (YOUTUBE_PLAYLIST_REGEX.test(trimmed)) {
    try {
      const playlist = await YouTube.getPlaylist(trimmed, { fetchAll: false });
      const videos = Array.isArray(playlist?.videos) ? playlist.videos.slice(0, MAX_PLAYLIST_ITEMS) : [];
      if (videos.length > 0) {
        const mapped = videos.map((v) => toSong(v, requestedBy, requestedById));
        return { items: mapped, sourceLabel: playlist.title || 'YouTube Playlist' };
      }
    } catch (err) {
      debugLog('playlist', `YouTube.getPlaylist failed (${err.message}); falling back to single track`);
    }
  }

  const single = await resolveTrack(trimmed, requestedBy, requestedById);
  return { items: single ? [single] : [], sourceLabel: null };
}

// ---------------------------------------------------------------------------
// Now Playing Card, Session Ended & Vote-Skip UI Helpers
// ---------------------------------------------------------------------------

/**
 * Computes total elapsed playback milliseconds including seek offset.
 * @param {GuildQueue} queue
 */
function getElapsedMs(queue) {
  if (!queue) return 0;
  return (queue.seekOffsetMs || 0) + (queue.currentResource?.playbackDuration || 0);
}

/**
 * Builds the Components v2 Now Playing payload for a guild queue.
 * @param {GuildQueue} queue
 */
function buildNowPlayingPayload(queue) {
  const settings = storage.getGuildSettings(queue.guildId);
  const isPaused = queue.player.state.status === AudioPlayerStatus.Paused;
  return buildNowPlayingCard(queue, settings, getElapsedMs(queue), isPaused, getBotAvatarUrl());
}

/**
 * Clears the periodic Now Playing refresh timer.
 * @param {GuildQueue} queue
 */
function clearNowPlayingTimer(queue) {
  if (queue?.nowPlayingTimer) {
    clearInterval(queue.nowPlayingTimer);
    queue.nowPlayingTimer = null;
  }
}

/**
 * Deletes the previous Now Playing message if it exists and clears persisted ID.
 * @param {GuildQueue} queue
 */
async function disableNowPlayingMessage(queue) {
  clearNowPlayingTimer(queue);
  await setNowPlayingMessage(queue, null);
}

/**
 * Replaces the active Now Playing message with the Session Ended card (auto-deleted after 30s).
 * @param {GuildQueue} queue
 */
async function showSessionEndedCard(queue) {
  clearNowPlayingTimer(queue);
  const payload = buildSessionEndedCard(getBotAvatarUrl());

  if (queue?.nowPlayingMessage) {
    const msg = queue.nowPlayingMessage;
    queue.nowPlayingMessage = null;
    storage.updateGuildSettings(queue.guildId, { lastNowPlayingMessageId: null });
    try {
      await msg.edit(payload);
      scheduleDelete(msg, 30_000);
      return;
    } catch {
      // Fall through to sending a new message if editing failed.
    }
  }

  if (!queue?.textChannelId) return;
  try {
    const channel = await client.channels.fetch(queue.textChannelId).catch(() => null);
    if (channel && channel.isTextBased()) {
      await sendTemp(channel, payload, 30_000);
    }
  } catch {
    // Ignore missing send permissions.
  }
}

/**
 * Sends a fresh Now Playing card (deleting any previous one) and starts its progress refresh timer.
 * @param {GuildQueue} queue
 */
async function postNowPlayingCard(queue) {
  clearNowPlayingTimer(queue);
  if (!queue.textChannelId || !queue.currentSong || queue.isDestroying) return;

  try {
    const channel = await client.channels.fetch(queue.textChannelId).catch(() => null);
    if (!channel || !channel.isTextBased()) return;

    const payload = buildNowPlayingPayload(queue);
    const msg = await channel.send(payload);
    await setNowPlayingMessage(queue, msg);

    if (queue.pendingPlayInteraction) {
      const pending = queue.pendingPlayInteraction;
      queue.pendingPlayInteraction = null;
      await safeDelete(pending);
    }

    queue.nowPlayingTimer = setInterval(() => {
      if (queue.isDestroying || !queue.currentSong || !queue.nowPlayingMessage) {
        clearNowPlayingTimer(queue);
        return;
      }
      if (queue.player.state.status !== AudioPlayerStatus.Playing) return;
      queue.nowPlayingMessage.edit(buildNowPlayingPayload(queue)).catch(() => {
        clearNowPlayingTimer(queue);
      });
    }, NOW_PLAYING_REFRESH_MS);

    if (typeof queue.nowPlayingTimer.unref === 'function') {
      queue.nowPlayingTimer.unref();
    }
  } catch {
    // Missing send permissions or deleted channel.
  }
}

/**
 * Edits the active Now Playing card in-place (e.g., on pause, autoplay toggle, shuffle, seek, or filter).
 * @param {GuildQueue} queue
 */
async function refreshNowPlayingCard(queue) {
  if (!queue?.nowPlayingMessage || !queue.currentSong || queue.isDestroying) return;
  await queue.nowPlayingMessage.edit(buildNowPlayingPayload(queue)).catch(() => {});
}

/**
 * Deletes any active vote-skip prompt message on the queue.
 * @param {GuildQueue} queue
 */
async function clearVoteSkipMessage(queue) {
  const msg = queue?.voteSkipMessage;
  if (!msg) return;
  queue.voteSkipMessage = null;
  await safeDelete(msg);
}

/**
 * Sends a temporary Components v2 text card (auto-deleted after 10s) to the guild's bound text channel.
 * @param {GuildQueue} queue
 * @param {number} accentColor
 * @param {string} text
 */
async function notifyTextChannelCard(queue, accentColor, text) {
  if (!queue.textChannelId) return;
  try {
    const channel = await client.channels.fetch(queue.textChannelId).catch(() => null);
    if (channel && channel.isTextBased()) {
      await sendTemp(channel, buildTextCard({ accentColor, text }), 10_000);
    }
  } catch {
    // Missing send permissions or deleted channel; ignore safely.
  }
}

/**
 * Destroys the guild's voice connection, kills processes, clears timers/status, and removes queue.
 * @param {string} guildId
 * @param {{ skipDisableNowPlaying?: boolean }} options
 */
async function cleanupQueue(guildId, options = {}) {
  const queue = queues.get(guildId);
  if (!queue || queue.isDestroying) return;
  queue.isDestroying = true;

  clearEmptyVcTimer(queue);
  if (!options.skipDisableNowPlaying) {
    await disableNowPlayingMessage(queue);
  } else {
    clearNowPlayingTimer(queue);
  }
  await clearVoteSkipMessage(queue);

  const channelId = queue.voiceChannelId;
  queue.songs = [];
  queue.currentSong = null;
  queue.currentResource = null;
  queue.pendingPlayInteraction = null;

  killStreamProcesses(queue);

  try {
    queue.player.stop(true);
  } catch {
    // Ignore player stop errors during teardown.
  }

  queues.delete(guildId);

  await clearVoiceStatus(channelId);

  if (queue.connection) {
    try {
      queue.connection.destroy();
    } catch {
      // Already destroyed.
    }
  }
}

/**
 * Creates or returns an active GuildQueue and connects to the target voice channel.
 * @param {import('discord.js').VoiceBasedChannel} voiceChannel
 * @param {string | null} textChannelId
 */
function getOrCreateQueue(voiceChannel, textChannelId) {
  const guildId = voiceChannel.guild.id;
  let queue = queues.get(guildId);

  if (queue && !queue.isDestroying) {
    if (textChannelId) {
      queue.textChannelId = textChannelId;
    }
    if (queue.connection && queue.voiceChannelId === voiceChannel.id) {
      return queue;
    }
  }

  const player = createAudioPlayer({
    behaviors: { noSubscriber: NoSubscriberBehavior.Pause },
  });

  const connection = joinVoiceChannel({
    channelId: voiceChannel.id,
    guildId,
    adapterCreator: voiceChannel.guild.voiceAdapterCreator,
    selfDeaf: true,
  });

  connection.subscribe(player);

  queue = {
    guildId,
    songs: [],
    previousSongs: [],
    currentSong: null,
    lastSong: null,
    currentResource: null,
    seekOffsetMs: 0,
    filter: 'off',
    loopMode: 'off',
    history: new Set(),
    skipVotes: new Set(),
    voteSkipMessage: null,
    nowPlayingMessage: null,
    nowPlayingTimer: null,
    pendingPlayInteraction: null,
    emptyVcTimer: null,
    skipRequested: false,
    isRestartingStream: false,
    player,
    connection,
    ytdlpProcess: null,
    ffmpegProcess: null,
    voiceChannelId: voiceChannel.id,
    textChannelId: textChannelId || null,
    isDestroying: false,
  };

  queues.set(guildId, queue);
  attachQueueListeners(queue);
  return queue;
}

/**
 * Attaches AudioPlayer and VoiceConnection lifecycle listeners to a GuildQueue.
 * @param {GuildQueue} queue
 */
function attachQueueListeners(queue) {
  const { guildId, player, connection } = queue;

  player.on('stateChange', (oldState, newState) => {
    debugLog('player', `Guild ${guildId}: ${oldState.status} -> ${newState.status}`);
  });

  connection.on('stateChange', (oldState, newState) => {
    debugLog('voice', `Guild ${guildId}: ${oldState.status} -> ${newState.status}`);
  });

  player.on(AudioPlayerStatus.Idle, () => {
    if (queue.isDestroying || queue.isRestartingStream) return;
    killStreamProcesses(queue);
    queue.currentSong = null;
    queue.currentResource = null;
    playNext(guildId).catch((err) => {
      console.error(`[player:Idle] Error advancing queue in guild ${guildId}:`, err);
    });
  });

  player.on('error', (err) => {
    console.error(`[player:error] Guild ${guildId}:`, err.message);
    if (queue.isDestroying || queue.isRestartingStream) return;
    killStreamProcesses(queue);
    queue.currentSong = null;
    queue.currentResource = null;
    playNext(guildId, { fromFailure: true }).catch((nextErr) => {
      console.error(`[player:error] Recovery failed in guild ${guildId}:`, nextErr);
    });
  });

  connection.on(VoiceConnectionStatus.Ready, () => {
    if (queue.isDestroying) return;
    const activeChannelId = connection.joinConfig?.channelId;
    if (activeChannelId && activeChannelId !== queue.voiceChannelId) {
      const previousChannelId = queue.voiceChannelId;
      queue.voiceChannelId = activeChannelId;

      clearVoiceStatus(previousChannelId);
      if (queue.currentSong) {
        setVoiceStatus(activeChannelId, queue.currentSong.title);
      }

      const settings = storage.getGuildSettings(guildId);
      if (settings.twentyFourSeven) {
        storage.updateGuildSettings(guildId, { voiceChannelId: activeChannelId });
      }
    }
    evaluateEmptyVcTimer(queue);
  });

  connection.on(VoiceConnectionStatus.Disconnected, async () => {
    if (queue.isDestroying) return;
    try {
      await Promise.race([
        entersState(connection, VoiceConnectionStatus.Signalling, 5_000),
        entersState(connection, VoiceConnectionStatus.Connecting, 5_000),
      ]);
    } catch {
      await cleanupQueue(guildId);
    }
  });

  connection.on(VoiceConnectionStatus.Destroyed, () => {
    if (!queue.isDestroying) {
      cleanupQueue(guildId);
    }
  });
}

// ---------------------------------------------------------------------------
// Playback & Autoplay Engine (Verified Playback Only)
// ---------------------------------------------------------------------------

/**
 * Builds yt-dlp CLI arguments for a given fallback stage.
 * @param {{ target: string, clientArgs: string[], useCookies: boolean }} stage
 */
function buildYtdlpArgs(stage) {
  const args = [
    '-f',
    'bestaudio[acodec=opus]/bestaudio',
    '-o',
    '-',
    '--no-playlist',
    '--no-cache-dir',
    '--quiet',
    '--js-runtimes',
    `node:${process.execPath}`,
    ...stage.clientArgs,
  ];

  if (stage.useCookies && COOKIES_PATH && fs.existsSync(COOKIES_PATH)) {
    args.push('--cookies', COOKIES_PATH);
  }
  if (EXTRA_YT_DLP_ARGS.length > 0) {
    args.push(...EXTRA_YT_DLP_ARGS);
  }
  args.push(stage.target);
  return args;
}

/**
 * Builds the ordered list of yt-dlp streaming stages for a song,
 * respecting the 30-minute YouTube 429 circuit breaker and SoundCloud-first mode.
 * @param {ReturnType<typeof toSong>} song
 */
function buildStreamStages(song) {
  const scQuery = `scsearch1:${song.title} ${song.author || ''}`.trim();
  const soundCloudStage = {
    label: 'SoundCloud Mirror',
    isYouTube: false,
    target: scQuery,
    clientArgs: [],
    useCookies: false,
  };

  if (Date.now() < youtubeBlockedUntil) {
    debugLog('yt-dlp', 'YouTube circuit breaker active; routing directly to SoundCloud.');
    return [soundCloudStage];
  }

  const youtubeStages = [
    {
      label: 'YouTube (mweb,default)',
      isYouTube: true,
      target: song.url,
      clientArgs: ['--extractor-args', 'youtube:player_client=mweb,default'],
      useCookies: true,
    },
    {
      label: 'YouTube (ios,android_vr)',
      isYouTube: true,
      target: song.url,
      clientArgs: ['--extractor-args', 'youtube:player_client=ios,android_vr'],
      useCookies: false,
    },
  ];

  if (PREFER_SOUNDCLOUD && !song.isDirectYouTubeUrl) {
    return [soundCloudStage, ...youtubeStages];
  }

  return [...youtubeStages, soundCloudStage];
}

/**
 * Spawns yt-dlp (with 3-stage anti-429 fallback) and optional ffmpeg-static,
 * streaming audio into AudioPlayer. Now Playing is only sent after verified audio output.
 * @param {GuildQueue} queue
 * @param {ReturnType<typeof toSong>} song
 * @param {{ seekSeconds?: number, isRestart?: boolean, fromPrevious?: boolean }} options
 */
function startSong(queue, song, options = {}) {
  const seekSeconds = Math.max(0, Math.floor(options.seekSeconds || 0));
  const isRestart = Boolean(options.isRestart);

  if (!isRestart) {
    if (queue.lastSong && !options.fromPrevious) {
      queue.previousSongs.push(queue.lastSong);
      if (queue.previousSongs.length > MAX_HISTORY_SIZE) {
        queue.previousSongs.shift();
      }
    }
    queue.skipVotes.clear();
    clearVoteSkipMessage(queue);
  }

  queue.seekOffsetMs = seekSeconds * 1000;
  queue.currentSong = song;
  queue.lastSong = song;
  queue.skipRequested = false;

  const stages = buildStreamStages(song);

  function spawnStreamStage(stageIndex) {
    if (queue.isDestroying) return;
    const stage = stages[stageIndex];
    const ytdlpArgs = buildYtdlpArgs(stage);

    queue.isRestartingStream = isRestart || stageIndex > 0;
    killStreamProcesses(queue);

    const ytdlp = spawn(YT_DLP_PATH, ytdlpArgs, {
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    queue.ytdlpProcess = ytdlp;
    debugLog(
      'yt-dlp',
      `Stage ${stageIndex + 1}/${stages.length} [${stage.label}] PID ${ytdlp.pid ?? 'unknown'} for "${song.title}"`
    );

    let hasStreamedAudio = false;
    let playbackVerified = false;
    let stageSettled = false;
    let stderrSnippet = '';

    const onPlayerPlaying = () => {
      maybeVerifyPlayback();
    };

    function detachVerificationListeners() {
      queue.player.removeListener(AudioPlayerStatus.Playing, onPlayerPlaying);
    }

    function maybeVerifyPlayback() {
      if (playbackVerified || stageSettled || queue.isDestroying || queue.ytdlpProcess !== ytdlp) {
        return;
      }
      if (!hasStreamedAudio || queue.player.state.status !== AudioPlayerStatus.Playing) {
        return;
      }

      playbackVerified = true;
      stageSettled = true;
      detachVerificationListeners();

      if (!isRestart) {
        recordHistory(queue.history, song.id);
        storage.recordGuildTrackPlay(queue.guildId, song);
      }

      setVoiceStatus(queue.voiceChannelId, song.title);

      if (isRestart) {
        refreshNowPlayingCard(queue);
      } else {
        postNowPlayingCard(queue);
      }
    }

    async function handleStageFailure(errText, exitCode, spawnErr) {
      if (stageSettled || playbackVerified || queue.isDestroying) return;
      stageSettled = true;
      detachVerificationListeners();

      const isYouTubeBlock = stage.isYouTube && YOUTUBE_BLOCK_REGEX.test(errText || '');
      if (isYouTubeBlock) {
        youtubeBlockedUntil = Date.now() + YOUTUBE_BLOCK_COOLDOWN_MS;
        debugLog('yt-dlp', 'YouTube block detected; 30-minute circuit breaker enabled.');
      }

      // If YouTube just tripped the circuit breaker, skip remaining YouTube stages and jump to SoundCloud.
      let nextIndex = stageIndex + 1;
      if (isYouTubeBlock) {
        while (nextIndex < stages.length && stages[nextIndex].isYouTube) {
          nextIndex++;
        }
      }

      if (nextIndex < stages.length) {
        debugLog(
          'yt-dlp',
          `Stage ${stageIndex + 1} (${stage.label}) failed before audio; falling back to Stage ${nextIndex + 1} (${stages[nextIndex].label})`
        );
        spawnStreamStage(nextIndex);
        return;
      }

      // All stages failed before emitting audio bytes.
      queue.isRestartingStream = true;
      killStreamProcesses(queue);
      queue.currentSong = null;
      queue.currentResource = null;
      try {
        queue.player.stop(true);
      } catch {
        // Ignore stop errors.
      }

      if (queue.pendingPlayInteraction) {
        const pending = queue.pendingPlayInteraction;
        queue.pendingPlayInteraction = null;
        await safeDelete(pending);
      }

      const isBlocked = YOUTUBE_BLOCK_REGEX.test(errText || '');
      let message;
      if (spawnErr) {
        message = `${textIcon('alert')}**Playback Failed**\nCould not start \`yt-dlp\` for **${song.title}**: \`${spawnErr.message}\``;
      } else if (isBlocked) {
        message = `${textIcon('alert')}**YouTube Blocked Playback (429 / Bot Check)**\nPlayback failed across all sources for **${song.title}**. Add or refresh \`cookiesPath\` in \`config.json\`.`;
      } else {
        message = `${textIcon('alert')}**Playback Failed**\nPlayback failed across all sources for **${song.title}** (\`yt-dlp\` exited with code \`${exitCode ?? 'unknown'}\`).`;
      }

      await notifyTextChannelCard(queue, ACCENT_ERROR, message);
      queue.isRestartingStream = false;
      await playNext(queue.guildId, { fromFailure: true });
    }

    ytdlp.stdout.once('data', () => {
      hasStreamedAudio = true;
      maybeVerifyPlayback();
    });

    queue.player.on(AudioPlayerStatus.Playing, onPlayerPlaying);

    ytdlp.stderr.on('data', (chunk) => {
      if (stderrSnippet.length < 512) {
        stderrSnippet += chunk.toString('utf8');
      }
    });

    ytdlp.stdout.on('error', () => {});
    ytdlp.stderr.on('error', () => {});

    ytdlp.on('error', (err) => {
      console.error(`[yt-dlp] Failed to spawn (${YT_DLP_PATH}):`, err.message);
      if (queue.ytdlpProcess === ytdlp) {
        queue.ytdlpProcess = null;
      }
      if (!playbackVerified && !ytdlp._killedByBot) {
        handleStageFailure('', null, err);
      }
    });

    ytdlp.on('close', (code) => {
      debugLog('yt-dlp', `Stage ${stageIndex + 1} PID ${ytdlp.pid ?? 'unknown'} exited with code ${code}`);
      detachVerificationListeners();
      if (queue.ytdlpProcess === ytdlp) {
        queue.ytdlpProcess = null;
      }

      if (ytdlp._killedByBot || stageSettled) return;

      const errText = stderrSnippet.trim();
      if (!playbackVerified) {
        if (errText) {
          console.warn(`[yt-dlp] Stage ${stageIndex + 1} pre-playback failure (code ${code}): ${errText}`);
        }
        handleStageFailure(errText, code, null);
        return;
      }

      if (code && code !== 0 && errText) {
        console.warn(`[yt-dlp] Exited mid-stream with code ${code}: ${errText}`);
      }
    });

    const filterCfg = FFMPEG_FILTERS[queue.filter] || FFMPEG_FILTERS.off;
    const needsFfmpeg = Boolean(filterCfg.af) || seekSeconds > 0;

    let resource;
    if (needsFfmpeg && ffmpegPath) {
      const ffmpegArgs = ['-hide_banner', '-loglevel', 'error', '-i', 'pipe:0'];
      if (seekSeconds > 0) {
        ffmpegArgs.push('-ss', String(seekSeconds));
      }
      if (filterCfg.af) {
        ffmpegArgs.push('-af', filterCfg.af);
      }
      ffmpegArgs.push('-f', 's16le', '-ar', '48000', '-ac', '2', 'pipe:1');

      const ffmpeg = spawn(ffmpegPath, ffmpegArgs, {
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      queue.ffmpegProcess = ffmpeg;

      ffmpeg.stdin.on('error', () => {});
      ffmpeg.stdout.on('error', () => {});
      ffmpeg.stderr.on('data', (chunk) => {
        debugLog('ffmpeg', chunk.toString('utf8').trim());
      });
      ffmpeg.on('close', () => {
        if (queue.ffmpegProcess === ffmpeg) {
          queue.ffmpegProcess = null;
        }
      });

      ytdlp.stdout.pipe(ffmpeg.stdin);
      resource = createAudioResource(ffmpeg.stdout, {
        inputType: StreamType.Raw,
      });
    } else {
      resource = createAudioResource(ytdlp.stdout, {
        inputType: StreamType.Arbitrary,
      });
    }

    resource.playStream?.on('error', () => {});
    queue.currentResource = resource;
    queue.player.play(resource);
    queue.isRestartingStream = false;

    maybeVerifyPlayback();
  }

  spawnStreamStage(0);
}

/**
 * Fetches the next related track for autoplay using youtube-sr, skipping recent history.
 * @param {GuildQueue} queue
 */
async function fetchAutoplayTrack(queue) {
  if (!queue.lastSong?.url) return null;

  try {
    const videoInfo = await YouTube.getVideo(queue.lastSong.url);
    const related = Array.isArray(videoInfo?.videos) ? videoInfo.videos : [];

    for (const candidate of related) {
      if (!candidate?.id || queue.history.has(candidate.id)) continue;
      return toSong(candidate, 'Autoplay', null);
    }
  } catch (err) {
    console.warn(`[autoplay] Failed to fetch related tracks for guild ${queue.guildId}:`, err.message);
  }

  return null;
}

/**
 * Plays the next queued song (handling loop modes & lazy playlist resolution), triggers autoplay, or ends session.
 * @param {string} guildId
 * @param {{ fromFailure?: boolean }} options
 */
async function playNext(guildId, options = {}) {
  const queue = queues.get(guildId);
  if (!queue || queue.isDestroying) return;

  const fromFailure = Boolean(options.fromFailure);

  if (!fromFailure && queue.loopMode === 'track' && queue.lastSong && !queue.skipRequested) {
    startSong(queue, queue.lastSong, { fromPrevious: true });
    return;
  }

  if (!fromFailure && queue.loopMode === 'queue' && queue.lastSong) {
    queue.songs.push(queue.lastSong);
  }
  queue.skipRequested = false;

  while (queue.songs.length > 0) {
    let nextSong = queue.songs.shift();
    if (nextSong.lazy) {
      const resolved = await resolveTrack(
        nextSong.searchQuery,
        nextSong.requestedBy,
        nextSong.requestedById
      );
      if (!resolved) {
        debugLog('queue', `Skipping unresolvable lazy track "${nextSong.title}"`);
        continue;
      }
      nextSong = resolved;
    }
    startSong(queue, nextSong);
    return;
  }

  const settings = storage.getGuildSettings(guildId);

  if (settings.autoplay && queue.lastSong && !fromFailure) {
    const autoplaySong = await fetchAutoplayTrack(queue);
    if (autoplaySong && !queue.isDestroying) {
      startSong(queue, autoplaySong);
      await notifyTextChannelCard(
        queue,
        ACCENT_DARK,
        `${textIcon('autoplay')}**Autoplay:** Queued **${autoplaySong.title}** \`[${autoplaySong.duration}]\``
      );
      return;
    }
  }

  await clearVoteSkipMessage(queue);
  await clearVoiceStatus(queue.voiceChannelId);

  if (settings.twentyFourSeven) {
    await disableNowPlayingMessage(queue);
    return;
  }

  await showSessionEndedCard(queue);
  await cleanupQueue(guildId, { skipDisableNowPlaying: true });
}

/**
 * Executes an immediate skip on the guild queue.
 * @param {GuildQueue} queue
 */
function performSkip(queue) {
  const skippedTitle = queue.currentSong?.title || 'Current track';
  queue.skipRequested = true;
  killStreamProcesses(queue);
  queue.player.stop(true);
  return skippedTitle;
}

/**
 * Handles smart vote-skip logic shared by `/skip`, Now Playing `music_skip`, and `vote_skip`.
 * @param {import('discord.js').CommandInteraction | import('discord.js').ButtonInteraction} interaction
 * @param {GuildQueue} queue
 */
async function handleSmartSkip(interaction, queue) {
  if (!queue || !queue.currentSong) {
    return interaction.reply(
      buildTextCard({
        accentColor: ACCENT_ERROR,
        text: 'There is nothing playing right now.',
        ephemeral: true,
      })
    );
  }

  const memberVoice = interaction.member?.voice?.channel;
  if (!memberVoice || memberVoice.id !== queue.voiceChannelId) {
    return interaction.reply(
      buildTextCard({
        accentColor: ACCENT_ERROR,
        text: `Join <#${queue.voiceChannelId}> to skip tracks.`,
        ephemeral: true,
      })
    );
  }

  const humanCount = getHumanVoiceCount(queue.guildId, queue.voiceChannelId);
  const isRequester =
    (queue.currentSong.requestedById && queue.currentSong.requestedById === interaction.user.id) ||
    queue.currentSong.requestedBy === interaction.user.tag;

  if (isRequester || humanCount <= 2) {
    const skippedTitle = performSkip(queue);
    await interaction.reply(
      buildTextCard({
        accentColor: ACCENT_DARK,
        text: `${textIcon('skip')}Skipped **${skippedTitle}** — Action done by <@${interaction.user.id}>`,
      })
    );
    scheduleDelete(interaction, 10_000);
    return;
  }

  const requiredVotes = Math.ceil(humanCount / 2);
  if (queue.skipVotes.has(interaction.user.id)) {
    return interaction.reply(
      buildTextCard({
        accentColor: ACCENT_DARK,
        text: `You already voted to skip (${queue.skipVotes.size}/${requiredVotes}).`,
        ephemeral: true,
      })
    );
  }

  queue.skipVotes.add(interaction.user.id);

  if (queue.skipVotes.size >= requiredVotes) {
    const skippedTitle = performSkip(queue);
    await interaction.reply(
      buildTextCard({
        accentColor: ACCENT_DARK,
        text: `${textIcon('skip')}Vote skip passed (${queue.skipVotes.size}/${requiredVotes})! Skipped **${skippedTitle}**.`,
      })
    );
    scheduleDelete(interaction, 10_000);
    return;
  }

  const voteRow = new ActionRowBuilder().addComponents(
    applyButtonIcon(
      new ButtonBuilder()
        .setCustomId('vote_skip')
        .setLabel(`Vote Skip (${queue.skipVotes.size}/${requiredVotes})`)
        .setStyle(ButtonStyle.Secondary),
      'skip',
      `Vote Skip (${queue.skipVotes.size}/${requiredVotes})`
    )
  );

  const voteText = `**Vote Skip** started for **${queue.currentSong.title}** — **${queue.skipVotes.size}/${requiredVotes}** votes needed.`;

  if (interaction.isButton() && interaction.customId === 'vote_skip') {
    return interaction.update({ content: voteText, components: [voteRow] });
  }

  const replyMsg = await interaction.reply({
    content: voteText,
    components: [voteRow],
    fetchReply: true,
  });
  queue.voteSkipMessage = replyMsg;
  return replyMsg;
}

// ---------------------------------------------------------------------------
// Discord Events
// ---------------------------------------------------------------------------

client.once(Events.ClientReady, async (readyClient) => {
  console.log(`[bot] Logged in as ${readyClient.user.tag}`);

  try {
    await readyClient.application.commands.set(slashCommands);
    console.log(`[bot] Registered ${slashCommands.length} global slash commands.`);
  } catch (err) {
    console.error('[bot] Failed to register slash commands:', err);
  }

  // Clean up any leftover Now Playing cards from before a restart.
  await cleanupOrphanedCards(readyClient);

  // Startup recovery for 24/7 guilds.
  const allSettings = storage.getAllGuildSettings();
  for (const [guildId, settings] of Object.entries(allSettings)) {
    if (!settings.twentyFourSeven || !settings.voiceChannelId) continue;

    try {
      const guild =
        readyClient.guilds.cache.get(guildId) ||
        (await readyClient.guilds.fetch(guildId).catch(() => null));
      if (!guild) {
        storage.updateGuildSettings(guildId, { twentyFourSeven: false, voiceChannelId: null });
        continue;
      }

      const channel =
        guild.channels.cache.get(settings.voiceChannelId) ||
        (await guild.channels.fetch(settings.voiceChannelId).catch(() => null));

      if (!channel || !channel.isVoiceBased()) {
        storage.updateGuildSettings(guildId, { twentyFourSeven: false, voiceChannelId: null });
        continue;
      }

      getOrCreateQueue(channel, settings.textChannelId);
      console.log(`[24/7] Rejoined "${channel.name}" in guild ${guild.name} (${guildId}).`);
    } catch (err) {
      console.error(`[24/7] Failed to rejoin guild ${guildId}:`, err.message);
    }
  }
});

client.on(Events.VoiceStateUpdate, (oldState, newState) => {
  const guildId = oldState.guild?.id || newState.guild?.id;
  if (!guildId) return;
  const queue = queues.get(guildId);
  if (!queue || queue.isDestroying) return;

  if (
    oldState.channelId === queue.voiceChannelId ||
    newState.channelId === queue.voiceChannelId
  ) {
    evaluateEmptyVcTimer(queue);
  }
});

client.on(Events.InteractionCreate, async (interaction) => {
  if (interaction.isAutocomplete()) {
    if (interaction.commandName !== 'play') return;

    const focused = interaction.options.getFocused().trim();
    const userId = interaction.user.id;

    const prev = autocompletePending.get(userId);
    if (prev) {
      clearTimeout(prev.timer);
      autocompletePending.delete(userId);
      prev.cancel();
    }

    if (focused.length < AUTOCOMPLETE_MIN_CHARS || /^https?:\/\//i.test(focused)) {
      await interaction.respond([]).catch(() => {});
      return;
    }

    const cacheKey = focused.toLowerCase();
    const cached = autocompleteCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      debugLog('autocomplete', `Cache hit for "${focused}" (${cached.choices.length} choices)`);
      await interaction.respond(cached.choices).catch(() => {});
      return;
    }

    const shouldProceed = await new Promise((resolve) => {
      const timer = setTimeout(() => {
        autocompletePending.delete(userId);
        resolve(true);
      }, AUTOCOMPLETE_DEBOUNCE_MS);
      autocompletePending.set(userId, {
        timer,
        cancel: () => resolve(false),
      });
    });

    if (!shouldProceed) {
      await interaction.respond([]).catch(() => {});
      return;
    }

    debugLog('autocomplete', `Searching for "${focused}" after typing pause`);
    const startedAt = Date.now();
    try {
      const results = await Promise.race([
        searchVideosSafe(focused, 5),
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error('YouTube search timed out (>2200ms)')), 2200)
        ),
      ]);

      const choices = results
        .filter((video) => video?.id)
        .slice(0, 5)
        .map((video) => {
          const duration = video.durationFormatted || 'LIVE';
          const suffix = ` (${duration})`;
          const maxTitleLen = Math.max(10, 100 - suffix.length);
          const rawTitle = video.title || 'Unknown Title';
          const title =
            rawTitle.length > maxTitleLen
              ? `${rawTitle.slice(0, maxTitleLen - 3)}...`
              : rawTitle;
          return {
            name: `${title}${suffix}`.slice(0, 100),
            value: `https://www.youtube.com/watch?v=${video.id}`,
          };
        });

      if (autocompleteCache.size >= 100) {
        const oldestKey = autocompleteCache.keys().next().value;
        autocompleteCache.delete(oldestKey);
      }
      autocompleteCache.set(cacheKey, {
        choices,
        expiresAt: Date.now() + AUTOCOMPLETE_CACHE_TTL_MS,
      });

      debugLog('autocomplete', `Resolved ${choices.length} choices in ${Date.now() - startedAt}ms`);
      await interaction.respond(choices).catch((err) => {
        debugLog('autocomplete', `interaction.respond failed (${Date.now() - startedAt}ms):`, err.message);
      });
    } catch (err) {
      debugLog('autocomplete', `Search failed in ${Date.now() - startedAt}ms:`, err.message);
      await interaction.respond([]).catch(() => {});
    }
    return;
  }

  if (interaction.isButton()) {
    try {
      await handleButtonInteraction(interaction);
    } catch (err) {
      console.error(`[button:${interaction.customId}] Unhandled error:`, err);
      const payload = buildTextCard({
        accentColor: ACCENT_ERROR,
        text: 'An unexpected error occurred while handling that button.',
        ephemeral: true,
      });
      if (interaction.deferred || interaction.replied) {
        await interaction.followUp(payload).catch(() => {});
      } else {
        await interaction.reply(payload).catch(() => {});
      }
    }
    return;
  }

  if (!interaction.isChatInputCommand()) return;
  debugLog('command', `/${interaction.commandName} by ${interaction.user.tag} in guild ${interaction.guildId}`);

  if (!interaction.inGuild()) {
    await interaction.reply(
      buildTextCard({
        accentColor: ACCENT_ERROR,
        text: 'Commands can only be used inside a server.',
        ephemeral: true,
      })
    );
    return;
  }

  const { commandName, guildId } = interaction;

  try {
    switch (commandName) {
      case 'play':
        await handlePlay(interaction);
        break;
      case 'queue':
        await handleQueue(interaction);
        break;
      case 'skip':
        await handleSkip(interaction);
        break;
      case 'stop':
        await handleStop(interaction);
        break;
      case 'clear':
        await handleClear(interaction);
        break;
      case 'remove':
        await handleRemove(interaction);
        break;
      case 'filter':
        await handleFilter(interaction);
        break;
      case 'seek':
        await handleSeek(interaction);
        break;
      case 'favorite':
        await handleFavorite(interaction);
        break;
      case 'mixtape':
        await handleMixtape(interaction);
        break;
      case 'top':
        await handleTop(interaction);
        break;
      case 'autoplay':
        await handleAutoplay(interaction);
        break;
      case '247':
        await handleTwentyFourSeven(interaction, guildId);
        break;
      case 'debug':
        await handleDebug(interaction);
        break;
      default:
        break;
    }
  } catch (err) {
    console.error(`[command:${commandName}] Unhandled error:`, err);
    const payload = buildTextCard({
      accentColor: ACCENT_ERROR,
      text: 'An unexpected error occurred while executing that command.',
      ephemeral: true,
    });
    if (interaction.deferred || interaction.replied) {
      await interaction.followUp(payload).catch(() => {});
    } else {
      await interaction.reply(payload).catch(() => {});
    }
  }
});

// ---------------------------------------------------------------------------
// Button Interaction Handler
// ---------------------------------------------------------------------------

async function handleButtonInteraction(interaction) {
  if (!interaction.inGuild()) return;

  if (interaction.customId === 'top_play') {
    return queueTopTracks(interaction);
  }

  const queue = queues.get(interaction.guildId);
  if (!queue) {
    return interaction.reply(
      buildTextCard({
        accentColor: ACCENT_ERROR,
        text: 'There is no active music session right now.',
        ephemeral: true,
      })
    );
  }

  if (interaction.customId === 'vote_skip' || interaction.customId === 'music_skip') {
    return handleSmartSkip(interaction, queue);
  }

  const memberVoice = interaction.member?.voice?.channel;
  if (!memberVoice || memberVoice.id !== queue.voiceChannelId) {
    return interaction.reply(
      buildTextCard({
        accentColor: ACCENT_ERROR,
        text: `Join <#${queue.voiceChannelId}> to use player controls.`,
        ephemeral: true,
      })
    );
  }

  switch (interaction.customId) {
    case 'music_prev': {
      if (queue.previousSongs.length === 0) {
        return interaction.reply(
          buildTextCard({
            accentColor: ACCENT_ERROR,
            text: 'No previous track in history.',
            ephemeral: true,
          })
        );
      }
      const prevSong = queue.previousSongs.pop();
      if (queue.currentSong) {
        queue.songs.unshift(queue.currentSong);
      }
      await interaction.deferUpdate();
      startSong(queue, prevSong, { fromPrevious: true });
      return;
    }

    case 'music_pause': {
      if (!queue.currentSong) {
        return interaction.reply(
          buildTextCard({
            accentColor: ACCENT_ERROR,
            text: 'Nothing is playing right now.',
            ephemeral: true,
          })
        );
      }
      if (queue.player.state.status === AudioPlayerStatus.Paused) {
        queue.player.unpause();
      } else {
        queue.player.pause();
      }
      return interaction.update(buildNowPlayingPayload(queue));
    }

    case 'music_stop': {
      storage.updateGuildSettings(interaction.guildId, {
        twentyFourSeven: false,
        voiceChannelId: null,
      });
      await interaction.deferUpdate();
      await showSessionEndedCard(queue);
      await cleanupQueue(interaction.guildId, { skipDisableNowPlaying: true });
      const stopMsg = await interaction.followUp(
        buildTextCard({
          accentColor: ACCENT_SUCCESS,
          text: `${textIcon('check')}**Stopped playback successfully** — Action done by <@${interaction.user.id}>`,
        })
      );
      scheduleDelete(stopMsg, 10_000);
      return;
    }

    case 'music_autoplay': {
      const current = storage.getGuildSettings(interaction.guildId);
      storage.updateGuildSettings(interaction.guildId, {
        autoplay: !current.autoplay,
      });
      return interaction.update(buildNowPlayingPayload(queue));
    }

    case 'music_shuffle': {
      if (queue.songs.length < 2) {
        return interaction.reply(
          buildTextCard({
            accentColor: ACCENT_ERROR,
            text: 'Need at least 2 upcoming tracks to shuffle.',
            ephemeral: true,
          })
        );
      }
      shuffleArray(queue.songs);
      return interaction.update(buildNowPlayingPayload(queue));
    }

    case 'music_filter': {
      if (!queue.currentSong) {
        return interaction.reply(
          buildTextCard({
            accentColor: ACCENT_ERROR,
            text: 'Nothing is playing right now.',
            ephemeral: true,
          })
        );
      }
      const filterKeys = Object.keys(FFMPEG_FILTERS);
      const nextIdx = (filterKeys.indexOf(queue.filter) + 1) % filterKeys.length;
      queue.filter = filterKeys[nextIdx];
      const currentSec = Math.floor(getElapsedMs(queue) / 1000);

      await interaction.reply(
        buildTextCard({
          accentColor: ACCENT_DARK,
          text: `${textIcon('filter')}Audio filter cycled to **${FFMPEG_FILTERS[queue.filter].label}** (at \`${formatSeconds(currentSec)}\`).`,
          ephemeral: true,
        })
      );
      startSong(queue, queue.currentSong, { seekSeconds: currentSec, isRestart: true });
      return;
    }

    case 'music_fav': {
      if (!queue.currentSong) {
        return interaction.reply(
          buildTextCard({
            accentColor: ACCENT_ERROR,
            text: 'Nothing is playing right now to favorite.',
            ephemeral: true,
          })
        );
      }
      const { added, total } = storage.addUserFavorite(interaction.user.id, queue.currentSong);
      return interaction.reply(
        buildTextCard({
          accentColor: ACCENT_DARK,
          text: added
            ? `${textIcon('fav')}Saved **${queue.currentSong.title}** to your favorites (${total} total).`
            : `${textIcon('fav')}**${queue.currentSong.title}** is already in your favorites (${total} saved).`,
          ephemeral: true,
        })
      );
    }

    default:
      return;
  }
}

// ---------------------------------------------------------------------------
// Command Handlers
// ---------------------------------------------------------------------------

/**
 * Enqueues an array of tracks, starting the first immediately if idle.
 * @param {import('discord.js').VoiceBasedChannel} voiceChannel
 * @param {string} textChannelId
 * @param {Array<any>} items
 */
function enqueueItems(voiceChannel, textChannelId, items) {
  const queue = getOrCreateQueue(voiceChannel, textChannelId);
  const settings = storage.getGuildSettings(voiceChannel.guild.id);
  if (settings.twentyFourSeven) {
    storage.updateGuildSettings(voiceChannel.guild.id, {
      voiceChannelId: voiceChannel.id,
      textChannelId,
    });
  }

  const isIdle =
    !queue.currentSong && queue.player.state.status === AudioPlayerStatus.Idle;

  if (isIdle) {
    const [first, ...rest] = items;
    if (rest.length > 0) {
      queue.songs.push(...rest);
    }
    startSong(queue, first);
    return { startedNow: true, first, position: 1, addedRest: rest.length, queue };
  }

  const position = queue.songs.length + 1;
  queue.songs.push(...items);
  return { startedNow: false, first: items[0], position, addedRest: items.length, queue };
}

async function handlePlay(interaction) {
  const voiceChannel = interaction.member?.voice?.channel;
  if (!voiceChannel) {
    return interaction.reply(
      buildTextCard({
        accentColor: ACCENT_ERROR,
        text: 'Join a voice channel first so I know where to play.',
        ephemeral: true,
      })
    );
  }

  const existingQueue = queues.get(interaction.guildId);
  if (
    existingQueue &&
    existingQueue.voiceChannelId &&
    existingQueue.voiceChannelId !== voiceChannel.id
  ) {
    return interaction.reply(
      buildTextCard({
        accentColor: ACCENT_ERROR,
        text: `I am already connected to <#${existingQueue.voiceChannelId}>. Join that channel or use \`/stop\` first.`,
        ephemeral: true,
      })
    );
  }

  const query = interaction.options.getString('song', true);

  // Step 1: Searching card
  await interaction.reply(
    buildTextCard({
      accentColor: ACCENT_DARK,
      text: `${textIcon('nowPlaying')}Searching for **${query}**...`,
    })
  );

  let resolved;
  try {
    resolved = await resolvePlayInput(query, interaction.user.tag, interaction.user.id);
  } catch (err) {
    console.error('[play] Failed to resolve input:', err.message);
    await interaction.editReply(
      buildTextCard({
        accentColor: ACCENT_ERROR,
        text: `${textIcon('alert')}Could not load tracks from that link or search query.`,
      })
    );
    scheduleDelete(interaction, 10_000);
    return;
  }

  if (!resolved.items || resolved.items.length === 0) {
    await interaction.editReply(
      buildTextCard({
        accentColor: ACCENT_ERROR,
        text: `${textIcon('alert')}No playable tracks found for that query.`,
      })
    );
    scheduleDelete(interaction, 10_000);
    return;
  }

  // Step 2: Queued card (Now Playing card is sent in Step 3 only after verified audio stream)
  const { startedNow, first, position, queue } = enqueueItems(
    voiceChannel,
    interaction.channelId,
    resolved.items
  );

  await interaction.editReply(
    buildQueuedCard({
      song: first,
      position,
      extraCount: resolved.items.length - 1,
      sourceLabel: resolved.sourceLabel,
      botAvatarUrl: getBotAvatarUrl(),
    })
  );

  if (startedNow) {
    // Deleted automatically as soon as the Now Playing card appears.
    queue.pendingPlayInteraction = interaction;
  } else {
    // Queued behind other songs: auto-delete after 10 seconds.
    scheduleDelete(interaction, 10_000);
  }
}

async function handleQueue(interaction) {
  const queue = queues.get(interaction.guildId);
  const settings = storage.getGuildSettings(interaction.guildId);

  if (!queue || (!queue.currentSong && queue.songs.length === 0)) {
    return interaction.reply(
      buildTextCard({
        accentColor: ACCENT_DARK,
        text: `The queue is currently empty.\nAutoplay: **${settings.autoplay ? 'On' : 'Off'}** | 24/7: **${settings.twentyFourSeven ? 'On' : 'Off'}**`,
        ephemeral: true,
      })
    );
  }

  const pageSize = 10;
  const totalPages = Math.max(1, Math.ceil(queue.songs.length / pageSize));
  const requestedPage = interaction.options.getInteger('page') || 1;
  const page = Math.min(requestedPage, totalPages);
  const startIdx = (page - 1) * pageSize;
  const slice = queue.songs.slice(startIdx, startIdx + pageSize);

  const upcomingText =
    slice.length > 0
      ? slice
          .map((song, i) =>
            song.url
              ? `**${startIdx + i + 1}.** [${song.title}](${song.url}) \`[${song.duration}]\``
              : `**${startIdx + i + 1}.** ${song.title} \`[pending]\``
          )
          .join('\n')
      : '*No upcoming tracks in queue.*';

  const filterLabel = (FFMPEG_FILTERS[queue.filter] || FFMPEG_FILTERS.off).label;
  const loopLabel =
    queue.loopMode === 'track' ? 'Track' : queue.loopMode === 'queue' ? 'Queue' : 'Off';

  const embed = new EmbedBuilder()
    .setColor(ACCENT_DARK)
    .setTitle('Music Queue')
    .addFields(
      {
        name: 'Now Playing',
        value: queue.currentSong
          ? `[${queue.currentSong.title}](${queue.currentSong.url}) \`[${queue.currentSong.duration}]\``
          : '*Nothing playing*',
      },
      {
        name: `Up Next (${queue.songs.length} total)`,
        value: upcomingText.slice(0, 1024),
      }
    )
    .setFooter({
      text: `Page ${page}/${totalPages} • Loop: ${loopLabel} • Filter: ${filterLabel} • Autoplay: ${settings.autoplay ? 'On' : 'Off'} • 24/7: ${settings.twentyFourSeven ? 'On' : 'Off'}`,
    });

  if (queue.currentSong?.thumbnail) {
    embed.setThumbnail(queue.currentSong.thumbnail);
  }

  return interaction.reply({ embeds: [embed] });
}

async function handleSkip(interaction) {
  const queue = queues.get(interaction.guildId);
  return handleSmartSkip(interaction, queue);
}

async function handleStop(interaction) {
  const queue = queues.get(interaction.guildId);
  const settings = storage.getGuildSettings(interaction.guildId);

  if (!queue && !settings.twentyFourSeven) {
    return interaction.reply(
      buildTextCard({
        accentColor: ACCENT_ERROR,
        text: 'The bot is not currently active in a voice channel.',
        ephemeral: true,
      })
    );
  }

  storage.updateGuildSettings(interaction.guildId, {
    twentyFourSeven: false,
    voiceChannelId: null,
  });

  if (queue) {
    await showSessionEndedCard(queue);
    await cleanupQueue(interaction.guildId, { skipDisableNowPlaying: true });
  } else if (settings.voiceChannelId) {
    await clearVoiceStatus(settings.voiceChannelId);
  }

  await interaction.reply(
    buildTextCard({
      accentColor: ACCENT_SUCCESS,
      text: `${textIcon('check')}**Stopped playback successfully** — Action done by <@${interaction.user.id}>`,
    })
  );
  scheduleDelete(interaction, 10_000);
}

async function handleClear(interaction) {
  const queue = queues.get(interaction.guildId);
  if (!queue || queue.songs.length === 0) {
    return interaction.reply(
      buildTextCard({
        accentColor: ACCENT_ERROR,
        text: 'The upcoming queue is already empty.',
        ephemeral: true,
      })
    );
  }

  const count = queue.songs.length;
  queue.songs = [];

  await interaction.reply(
    buildTextCard({
      accentColor: ACCENT_DARK,
      text: `${textIcon('check')}Cleared **${count}** upcoming track${count === 1 ? '' : 's'} from the queue.`,
    })
  );
  scheduleDelete(interaction, 10_000);
}

async function handleRemove(interaction) {
  const queue = queues.get(interaction.guildId);
  if (!queue || queue.songs.length === 0) {
    return interaction.reply(
      buildTextCard({
        accentColor: ACCENT_ERROR,
        text: 'The upcoming queue is empty.',
        ephemeral: true,
      })
    );
  }

  const position = interaction.options.getInteger('position', true);
  if (position > queue.songs.length) {
    return interaction.reply(
      buildTextCard({
        accentColor: ACCENT_ERROR,
        text: `Invalid position. There are only **${queue.songs.length}** track(s) in the queue.`,
        ephemeral: true,
      })
    );
  }

  const [removed] = queue.songs.splice(position - 1, 1);
  await interaction.reply(
    buildTextCard({
      accentColor: ACCENT_DARK,
      text: `${textIcon('check')}Removed **#${position}**: **${removed.title}**.`,
    })
  );
  scheduleDelete(interaction, 10_000);
}

async function handleFilter(interaction) {
  const queue = queues.get(interaction.guildId);
  if (!queue || !queue.currentSong) {
    return interaction.reply(
      buildTextCard({
        accentColor: ACCENT_ERROR,
        text: 'Start playing a track first before applying a filter.',
        ephemeral: true,
      })
    );
  }

  const memberVoice = interaction.member?.voice?.channel;
  if (!memberVoice || memberVoice.id !== queue.voiceChannelId) {
    return interaction.reply(
      buildTextCard({
        accentColor: ACCENT_ERROR,
        text: `Join <#${queue.voiceChannelId}> to change audio filters.`,
        ephemeral: true,
      })
    );
  }

  const mode = interaction.options.getString('mode', true);
  if (!FFMPEG_FILTERS[mode]) {
    return interaction.reply(
      buildTextCard({
        accentColor: ACCENT_ERROR,
        text: 'Unknown filter preset.',
        ephemeral: true,
      })
    );
  }

  queue.filter = mode;
  const currentSec = Math.floor(getElapsedMs(queue) / 1000);
  startSong(queue, queue.currentSong, { seekSeconds: currentSec, isRestart: true });

  await interaction.reply(
    buildTextCard({
      accentColor: ACCENT_DARK,
      text: `${textIcon('filter')}Audio filter set to **${FFMPEG_FILTERS[mode].label}** (resumed at \`${formatSeconds(currentSec)}\`).`,
    })
  );
  scheduleDelete(interaction, 10_000);
}

async function handleSeek(interaction) {
  const queue = queues.get(interaction.guildId);
  if (!queue || !queue.currentSong) {
    return interaction.reply(
      buildTextCard({
        accentColor: ACCENT_ERROR,
        text: 'There is nothing playing right now.',
        ephemeral: true,
      })
    );
  }

  const memberVoice = interaction.member?.voice?.channel;
  if (!memberVoice || memberVoice.id !== queue.voiceChannelId) {
    return interaction.reply(
      buildTextCard({
        accentColor: ACCENT_ERROR,
        text: `Join <#${queue.voiceChannelId}> to seek.`,
        ephemeral: true,
      })
    );
  }

  const rawPos = interaction.options.getString('position', true);
  const targetSec = parseSeekInput(rawPos);
  if (targetSec === null) {
    return interaction.reply(
      buildTextCard({
        accentColor: ACCENT_ERROR,
        text: 'Invalid timestamp. Use seconds (e.g. `90`) or `MM:SS` (e.g. `1:30`).',
        ephemeral: true,
      })
    );
  }

  const totalSec = parseDurationToSeconds(queue.currentSong.duration);
  if (totalSec > 0 && targetSec >= totalSec) {
    return interaction.reply(
      buildTextCard({
        accentColor: ACCENT_ERROR,
        text: `Timestamp exceeds track duration (\`${queue.currentSong.duration}\`).`,
        ephemeral: true,
      })
    );
  }

  startSong(queue, queue.currentSong, { seekSeconds: targetSec, isRestart: true });
  await interaction.reply(
    buildTextCard({
      accentColor: ACCENT_DARK,
      text: `${textIcon('skip')}Seeked to \`${formatSeconds(targetSec)}\`.`,
    })
  );
  scheduleDelete(interaction, 10_000);
}

async function handleFavorite(interaction) {
  const queue = queues.get(interaction.guildId);
  if (!queue || !queue.currentSong) {
    return interaction.reply(
      buildTextCard({
        accentColor: ACCENT_ERROR,
        text: 'Nothing is playing right now to favorite.',
        ephemeral: true,
      })
    );
  }

  const { added, total } = storage.addUserFavorite(interaction.user.id, queue.currentSong);
  return interaction.reply(
    buildTextCard({
      accentColor: ACCENT_DARK,
      text: added
        ? `${textIcon('fav')}Saved **${queue.currentSong.title}** to your favorites (${total} total).`
        : `${textIcon('fav')}**${queue.currentSong.title}** is already in your favorites (${total} saved).`,
      ephemeral: true,
    })
  );
}

async function handleMixtape(interaction) {
  const voiceChannel = interaction.member?.voice?.channel;
  if (!voiceChannel) {
    return interaction.reply(
      buildTextCard({
        accentColor: ACCENT_ERROR,
        text: 'Join a voice channel first to play your mixtape.',
        ephemeral: true,
      })
    );
  }

  const existingQueue = queues.get(interaction.guildId);
  if (
    existingQueue &&
    existingQueue.voiceChannelId &&
    existingQueue.voiceChannelId !== voiceChannel.id
  ) {
    return interaction.reply(
      buildTextCard({
        accentColor: ACCENT_ERROR,
        text: `I am already connected to <#${existingQueue.voiceChannelId}>. Join that channel or use \`/stop\` first.`,
        ephemeral: true,
      })
    );
  }

  const favorites = storage.getUserFavorites(interaction.user.id);
  if (favorites.length === 0) {
    return interaction.reply(
      buildTextCard({
        accentColor: ACCENT_ERROR,
        text: 'Your favorites list is empty! Use `/favorite` or click 🤍 while a song is playing.',
        ephemeral: true,
      })
    );
  }

  const items = favorites.map((fav) => ({
    ...fav,
    author: fav.author || 'YouTube',
    requestedBy: interaction.user.tag,
    requestedById: interaction.user.id,
    lazy: false,
  }));
  shuffleArray(items);

  const { startedNow, first, addedRest } = enqueueItems(
    voiceChannel,
    interaction.channelId,
    items
  );

  const text = startedNow
    ? `${textIcon('shuffle')}Shuffled your mixtape (**${items.length}** tracks)! Starting **${first.title}**` +
      (addedRest > 0 ? ` and queued **${addedRest}** more.` : '.')
    : `${textIcon('shuffle')}Shuffled and queued **${items.length}** tracks from your mixtape.`;

  await interaction.reply(buildTextCard({ accentColor: ACCENT_DARK, text }));
  scheduleDelete(interaction, 10_000);
}

/**
 * Queues the server's top 10 most-played tracks.
 * @param {import('discord.js').CommandInteraction | import('discord.js').ButtonInteraction} interaction
 */
async function queueTopTracks(interaction) {
  const voiceChannel = interaction.member?.voice?.channel;
  if (!voiceChannel) {
    return interaction.reply(
      buildTextCard({
        accentColor: ACCENT_ERROR,
        text: 'Join a voice channel first to play the server top tracks.',
        ephemeral: true,
      })
    );
  }

  const existingQueue = queues.get(interaction.guildId);
  if (
    existingQueue &&
    existingQueue.voiceChannelId &&
    existingQueue.voiceChannelId !== voiceChannel.id
  ) {
    return interaction.reply(
      buildTextCard({
        accentColor: ACCENT_ERROR,
        text: `I am already connected to <#${existingQueue.voiceChannelId}>. Join that channel or use \`/stop\` first.`,
        ephemeral: true,
      })
    );
  }

  const top = storage.getGuildTopTracks(interaction.guildId, 10);
  if (top.length === 0) {
    return interaction.reply(
      buildTextCard({
        accentColor: ACCENT_ERROR,
        text: 'No tracks have been played on this server yet.',
        ephemeral: true,
      })
    );
  }

  const items = top.map((track) => ({
    id: track.id,
    title: track.title,
    author: track.author || 'YouTube',
    url: track.url,
    duration: track.duration || 'LIVE',
    thumbnail: track.thumbnail || null,
    requestedBy: interaction.user.tag,
    requestedById: interaction.user.id,
    lazy: false,
  }));

  const { startedNow, first, addedRest } = enqueueItems(
    voiceChannel,
    interaction.channelId,
    items
  );

  const text = startedNow
    ? `${textIcon('play')}Playing server Top 10! Starting **${first.title}**` +
      (addedRest > 0 ? ` and queued **${addedRest}** more.` : '.')
    : `${textIcon('play')}Queued **${items.length}** tracks from the server Top 10.`;

  await interaction.reply(buildTextCard({ accentColor: ACCENT_DARK, text }));
  scheduleDelete(interaction, 10_000);
}

async function handleTop(interaction) {
  const shouldPlay = interaction.options.getBoolean('play') || false;
  if (shouldPlay) {
    return queueTopTracks(interaction);
  }

  const top = storage.getGuildTopTracks(interaction.guildId, 10);
  if (top.length === 0) {
    return interaction.reply(
      buildTextCard({
        accentColor: ACCENT_ERROR,
        text: 'No tracks have been played on this server yet.',
        ephemeral: true,
      })
    );
  }

  const lines = top.map(
    (t, idx) =>
      `**${idx + 1}.** [${t.title}](${t.url}) \`[${t.duration}]\` — **${t.plays}** play${t.plays === 1 ? '' : 's'}`
  );

  const embed = new EmbedBuilder()
    .setColor(ACCENT_DARK)
    .setTitle(`${interaction.guild.name} — Top 10 Tracks`)
    .setDescription(lines.join('\n').slice(0, 4096));

  const row = new ActionRowBuilder().addComponents(
    applyButtonIcon(
      new ButtonBuilder()
        .setCustomId('top_play')
        .setLabel('Play Top 10')
        .setStyle(ButtonStyle.Secondary),
      'play',
      'Play Top 10'
    )
  );

  return interaction.reply({ embeds: [embed], components: [row] });
}

async function handleAutoplay(interaction) {
  const current = storage.getGuildSettings(interaction.guildId);
  const next = storage.updateGuildSettings(interaction.guildId, {
    autoplay: !current.autoplay,
  });

  const queue = queues.get(interaction.guildId);
  if (queue) {
    refreshNowPlayingCard(queue);
  }

  await interaction.reply(
    buildTextCard({
      accentColor: ACCENT_DARK,
      text: `${textIcon('autoplay')}Autoplay is now **${next.autoplay ? 'Enabled' : 'Disabled'}**.`,
    })
  );
  scheduleDelete(interaction, 10_000);
}

async function handleTwentyFourSeven(interaction, guildId) {
  const current = storage.getGuildSettings(guildId);
  const nextEnabled = !current.twentyFourSeven;

  const queue = queues.get(guildId);
  const memberVoice = interaction.member?.voice?.channel;
  const targetVoiceId = queue?.voiceChannelId || memberVoice?.id || current.voiceChannelId;

  if (nextEnabled && !targetVoiceId) {
    return interaction.reply(
      buildTextCard({
        accentColor: ACCENT_ERROR,
        text: 'Join a voice channel (or have the bot in one) before enabling 24/7 mode.',
        ephemeral: true,
      })
    );
  }

  storage.updateGuildSettings(guildId, {
    twentyFourSeven: nextEnabled,
    voiceChannelId: nextEnabled ? targetVoiceId : null,
    textChannelId: nextEnabled ? interaction.channelId : current.textChannelId,
  });

  if (nextEnabled && !queue && memberVoice) {
    getOrCreateQueue(memberVoice, interaction.channelId);
  } else if (queue) {
    evaluateEmptyVcTimer(queue);
    refreshNowPlayingCard(queue);
  }

  await interaction.reply(
    buildTextCard({
      accentColor: ACCENT_DARK,
      text: nextEnabled
        ? `${textIcon('check')}24/7 mode **Enabled** for <#${targetVoiceId}>.`
        : `${textIcon('check')}24/7 mode **Disabled**.`,
    })
  );
  scheduleDelete(interaction, 10_000);
}

async function handleDebug(interaction) {
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  const ytDlpVersion = await new Promise((resolve) => {
    execFile(YT_DLP_PATH, ['--version'], { timeout: 3000 }, (err, stdout) => {
      if (err) {
        resolve(`Error: ${err.message}`);
      } else {
        resolve(stdout.trim() || 'Unknown');
      }
    });
  });

  const memMb = (process.memoryUsage().rss / 1024 / 1024).toFixed(1);
  const uptimeSec = Math.floor(process.uptime());
  const queue = queues.get(interaction.guildId);
  const settings = storage.getGuildSettings(interaction.guildId);

  const embed = new EmbedBuilder()
    .setColor(ACCENT_DARK)
    .setTitle('Bot Debug Diagnostics')
    .addFields(
      {
        name: 'Runtime',
        value: [
          `Node: \`${process.version}\``,
          `RAM (RSS): \`${memMb} MB\``,
          `Uptime: \`${uptimeSec}s\``,
          `Debug Logs: \`${DEBUG ? 'Enabled' : 'Disabled'}\``,
        ].join('\n'),
        inline: true,
      },
      {
        name: 'Media Binaries',
        value: [
          `yt-dlp (\`${YT_DLP_PATH}\`): \`${ytDlpVersion}\``,
          `ffmpeg-static: \`${ffmpegPath ? 'Available' : 'Missing'}\``,
        ].join('\n'),
        inline: true,
      },
      {
        name: 'Guild State',
        value: [
          `Active Queues (Global): \`${queues.size}\``,
          `Voice Connection: \`${queue?.connection?.state?.status || 'none'}\``,
          `Audio Player: \`${queue?.player?.state?.status || 'none'}\``,
          `yt-dlp PID: \`${queue?.ytdlpProcess?.pid || 'none'}\` | ffmpeg PID: \`${queue?.ffmpegProcess?.pid || 'none'}\``,
          `Current Track: \`${queue?.currentSong?.title || 'none'}\``,
          `Filter: \`${queue?.filter || 'off'}\` | Loop: \`${queue?.loopMode || 'off'}\``,
          `Queued: \`${queue?.songs?.length ?? 0}\` | History: \`${queue?.history?.size ?? 0}/${MAX_HISTORY_SIZE}\``,
          `Autoplay: \`${settings.autoplay}\` | 24/7: \`${settings.twentyFourSeven}\``,
        ].join('\n'),
      }
    );

  return interaction.editReply({ embeds: [embed] });
}

// ---------------------------------------------------------------------------
// Graceful Shutdown
// ---------------------------------------------------------------------------

async function shutdown(signal) {
  console.log(`[bot] Received ${signal}; shutting down...`);
  for (const guildId of [...queues.keys()]) {
    await cleanupQueue(guildId);
  }
  storage.flushSync();
  client.destroy();
  process.exit(0);
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

// ---------------------------------------------------------------------------
// Start Client
// ---------------------------------------------------------------------------

if (!config.token || config.token === 'YOUR_BOT_TOKEN') {
  console.error('[bot] Please set your Discord bot token in config.json before starting.');
  process.exit(1);
}

client.login(config.token).catch((err) => {
  console.error('[bot] Failed to login:', err);
  process.exit(1);
});
