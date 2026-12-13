const fs = require('fs');
const path = require('path');

const DATA_DIR = path.join(__dirname, '..', 'data');
const GUILDS_FILE = path.join(DATA_DIR, 'guilds.json');
const USERS_FILE = path.join(DATA_DIR, 'users.json');

const DEFAULT_GUILD_SETTINGS = Object.freeze({
  twentyFourSeven: false,
  autoplay: false,
  voiceChannelId: null,
  textChannelId: null,
  lastNowPlayingMessageId: null,
  topTracks: {},
});

const DEFAULT_USER_DATA = Object.freeze({
  favorites: [],
});

const WRITE_DEBOUNCE_MS = 250;
const MAX_FAVORITES = 100;
const MAX_STORED_TOP_TRACKS = 100;

/**
 * Creates a debounced, atomic JSON store for a single file.
 * @param {string} filePath
 * @param {string} label
 */
function createJsonStore(filePath, label) {
  const tempPath = `${filePath}.tmp`;
  let cache = {};
  let writeTimer = null;
  let writeChain = Promise.resolve();
  let dirty = false;

  function init() {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    if (!fs.existsSync(filePath)) {
      fs.writeFileSync(filePath, '{}\n', 'utf8');
      cache = {};
      return;
    }

    try {
      const raw = fs.readFileSync(filePath, 'utf8').trim();
      if (!raw) {
        cache = {};
        return;
      }
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        cache = parsed;
      } else {
        console.warn(`[storage] ${label} had invalid root structure; resetting to {}.`);
        cache = {};
      }
    } catch (err) {
      console.error(`[storage] Failed to parse ${label}; starting with empty state:`, err.message);
      cache = {};
    }
  }

  function scheduleWrite() {
    dirty = true;
    if (writeTimer) {
      clearTimeout(writeTimer);
    }

    writeTimer = setTimeout(() => {
      writeTimer = null;
      const snapshot = JSON.stringify(cache, null, 2) + '\n';
      dirty = false;

      writeChain = writeChain
        .then(async () => {
          await fs.promises.mkdir(DATA_DIR, { recursive: true });
          await fs.promises.writeFile(tempPath, snapshot, 'utf8');
          await fs.promises.rename(tempPath, filePath);
        })
        .catch((err) => {
          console.error(`[storage] Failed to write ${label}:`, err);
        });
    }, WRITE_DEBOUNCE_MS);

    if (typeof writeTimer.unref === 'function') {
      writeTimer.unref();
    }
  }

  function flushSync() {
    if (writeTimer) {
      clearTimeout(writeTimer);
      writeTimer = null;
    }
    if (!dirty) return;

    try {
      fs.mkdirSync(DATA_DIR, { recursive: true });
      fs.writeFileSync(tempPath, JSON.stringify(cache, null, 2) + '\n', 'utf8');
      fs.renameSync(tempPath, filePath);
      dirty = false;
    } catch (err) {
      console.error(`[storage] Failed to flush ${label} synchronously:`, err);
    }
  }

  init();

  return {
    getCache: () => cache,
    scheduleWrite,
    flushSync,
  };
}

const guildStore = createJsonStore(GUILDS_FILE, 'data/guilds.json');
const userStore = createJsonStore(USERS_FILE, 'data/users.json');

/**
 * Returns normalized settings for a guild.
 * @param {string} guildId
 */
function getGuildSettings(guildId) {
  const raw = guildStore.getCache()[guildId] || {};
  return {
    ...DEFAULT_GUILD_SETTINGS,
    ...raw,
    topTracks: raw.topTracks && typeof raw.topTracks === 'object' ? raw.topTracks : {},
  };
}

/**
 * Returns a snapshot map of all stored guild settings.
 */
function getAllGuildSettings() {
  const result = {};
  for (const guildId of Object.keys(guildStore.getCache())) {
    result[guildId] = getGuildSettings(guildId);
  }
  return result;
}

/**
 * Updates settings for a guild in memory and queues a debounced disk write.
 * @param {string} guildId
 * @param {Partial<typeof DEFAULT_GUILD_SETTINGS>} updates
 */
function updateGuildSettings(guildId, updates) {
  const cache = guildStore.getCache();
  cache[guildId] = {
    ...getGuildSettings(guildId),
    ...updates,
  };
  guildStore.scheduleWrite();
  return getGuildSettings(guildId);
}

/**
 * Increments play count for a track in a guild's topTracks map (bounded to MAX_STORED_TOP_TRACKS).
 * @param {string} guildId
 * @param {{ id?: string, title: string, url: string, duration?: string, thumbnail?: string | null }} song
 */
function recordGuildTrackPlay(guildId, song) {
  if (!guildId || !song?.url) return;
  const key = song.id || song.url;
  const settings = getGuildSettings(guildId);
  const topTracks = { ...settings.topTracks };
  const existing = topTracks[key];

  topTracks[key] = {
    id: song.id || null,
    title: song.title || 'Unknown Title',
    url: song.url,
    duration: song.duration || 'LIVE',
    thumbnail: song.thumbnail || null,
    plays: (existing?.plays || 0) + 1,
    lastPlayedAt: Date.now(),
  };

  // Prune least-played entries if map grows beyond MAX_STORED_TOP_TRACKS.
  const entries = Object.entries(topTracks);
  if (entries.length > MAX_STORED_TOP_TRACKS) {
    entries.sort((a, b) => (b[1].plays - a[1].plays) || (b[1].lastPlayedAt - a[1].lastPlayedAt));
    const pruned = {};
    for (const [k, v] of entries.slice(0, MAX_STORED_TOP_TRACKS)) {
      pruned[k] = v;
    }
    updateGuildSettings(guildId, { topTracks: pruned });
    return;
  }

  updateGuildSettings(guildId, { topTracks });
}

/**
 * Returns the top N most-played tracks for a guild.
 * @param {string} guildId
 * @param {number} limit
 */
function getGuildTopTracks(guildId, limit = 10) {
  const { topTracks } = getGuildSettings(guildId);
  return Object.values(topTracks)
    .sort((a, b) => (b.plays - a.plays) || ((b.lastPlayedAt || 0) - (a.lastPlayedAt || 0)))
    .slice(0, limit);
}

/**
 * Returns normalized user data.
 * @param {string} userId
 */
function getUserData(userId) {
  const raw = userStore.getCache()[userId] || {};
  return {
    ...DEFAULT_USER_DATA,
    ...raw,
    favorites: Array.isArray(raw.favorites) ? raw.favorites : [],
  };
}

/**
 * Returns a user's saved favorite tracks.
 * @param {string} userId
 */
function getUserFavorites(userId) {
  return [...getUserData(userId).favorites];
}

/**
 * Adds a track to a user's favorites in data/users.json.
 * Returns { added: boolean, total: number }.
 * @param {string} userId
 * @param {{ id?: string, title: string, url: string, duration?: string, thumbnail?: string | null }} song
 */
function addUserFavorite(userId, song) {
  if (!userId || !song?.url) return { added: false, total: 0 };
  const cache = userStore.getCache();
  const data = getUserData(userId);
  const exists = data.favorites.some(
    (fav) => (song.id && fav.id === song.id) || fav.url === song.url
  );

  if (exists) {
    return { added: false, total: data.favorites.length };
  }

  const nextFavorites = [
    ...data.favorites,
    {
      id: song.id || null,
      title: song.title || 'Unknown Title',
      url: song.url,
      duration: song.duration || 'LIVE',
      thumbnail: song.thumbnail || null,
    },
  ].slice(-MAX_FAVORITES);

  cache[userId] = {
    ...data,
    favorites: nextFavorites,
  };
  userStore.scheduleWrite();
  return { added: true, total: nextFavorites.length };
}

/**
 * Flushes any pending writes synchronously (for graceful shutdown).
 */
function flushSync() {
  guildStore.flushSync();
  userStore.flushSync();
}

module.exports = {
  getGuildSettings,
  getAllGuildSettings,
  updateGuildSettings,
  recordGuildTrackPlay,
  getGuildTopTracks,
  getUserFavorites,
  addUserFavorite,
  flushSync,
};
