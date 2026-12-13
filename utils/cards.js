const {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ContainerBuilder,
  EmbedBuilder,
  MessageFlags,
  SectionBuilder,
  TextDisplayBuilder,
  ThumbnailBuilder,
} = require('discord.js');
const config = require('../config.json');
const { FFMPEG_FILTERS, buildProgressBar, formatDurationWords } = require('./media');

const ACCENT_DARK = 0x09090b;
const ACCENT_PURPLE = 0x8b5cf6;
const ACCENT_ERROR = 0xef4444;
const ACCENT_SUCCESS = 0x22c55e;

const DEFAULT_EMOJIS = Object.freeze({
  nowPlaying: '<:now_playing:000000000000000000>',
  prev: '<:prev:000000000000000000>',
  play: '<:play:000000000000000000>',
  pause: '<:pause:000000000000000000>',
  skip: '<:skip:000000000000000000>',
  stop: '<:stop:000000000000000000>',
  autoplay: '<:autoplay:000000000000000000>',
  shuffle: '<:shuffle:000000000000000000>',
  filter: '<:filter:000000000000000000>',
  fav: '<:fav:000000000000000000>',
  check: '<:check:000000000000000000>',
  alert: '<:alert:000000000000000000>',
});

const EMOJIS = Object.freeze({
  ...DEFAULT_EMOJIS,
  ...(config.emojis && typeof config.emojis === 'object' ? config.emojis : {}),
});

/**
 * Returns true if the custom Discord emoji string has a real (non-placeholder) Snowflake ID.
 * @param {string} emojiStr
 */
function hasRealEmojiId(emojiStr) {
  if (typeof emojiStr !== 'string') return false;
  const match = emojiStr.match(/^<a?:[\w]+:(\d{17,20})>$/);
  return Boolean(match && !/^0+$/.test(match[1]));
}

/**
 * Applies a custom Application Emoji to a ButtonBuilder when configured,
 * falling back to a clean text label if the ID is still a 000000... placeholder.
 * @param {ButtonBuilder} btn
 * @param {string} emojiKey
 * @param {string} fallbackLabel
 */
function applyButtonIcon(btn, emojiKey, fallbackLabel) {
  const emojiStr = EMOJIS[emojiKey];
  if (hasRealEmojiId(emojiStr)) {
    return btn.setEmoji(emojiStr);
  }
  return btn.setLabel(fallbackLabel);
}

/**
 * Formats an Application Emoji for inline text (omits placeholder 000000... IDs so text stays clean).
 * @param {keyof typeof DEFAULT_EMOJIS} key
 */
function textIcon(key) {
  const emojiStr = EMOJIS[key];
  return hasRealEmojiId(emojiStr) ? `${emojiStr} ` : '';
}

/**
 * Builds a compact Components v2 text card inside a ContainerBuilder.
 * @param {{ accentColor?: number, text: string, ephemeral?: boolean }} options
 */
function buildTextCard({ accentColor = ACCENT_DARK, text, ephemeral = false }) {
  const container = new ContainerBuilder()
    .setAccentColor(accentColor)
    .addTextDisplayComponents(new TextDisplayBuilder().setContent(text));

  const flags = ephemeral
    ? [MessageFlags.IsComponentsV2, MessageFlags.Ephemeral]
    : [MessageFlags.IsComponentsV2];

  return { components: [container], flags };
}

/**
 * Builds the Step 2 "Queued at position #X" Components v2 card.
 * @param {{ song: any, position: number, extraCount?: number, sourceLabel?: string | null, botAvatarUrl: string }} options
 */
function buildQueuedCard({ song, position, extraCount = 0, sourceLabel = null, botAvatarUrl }) {
  const author = song.author || 'YouTube';
  const durationBadge = `\`[${song.duration || 'LIVE'}]\``;
  const extraLine =
    extraCount > 0
      ? `\n+ **${extraCount}** more track${extraCount === 1 ? '' : 's'} from **${sourceLabel || 'Playlist'}**`
      : '';

  const text = [
    `${textIcon('check')}**Queued at position #${position}**`,
    `[${song.title}](${song.url}) - ${author} ${durationBadge}`,
    extraLine,
  ]
    .filter(Boolean)
    .join('\n');

  const section = new SectionBuilder()
    .addTextDisplayComponents(new TextDisplayBuilder().setContent(text))
    .setThumbnailAccessory(new ThumbnailBuilder().setURL(song.thumbnail || botAvatarUrl));

  const container = new ContainerBuilder()
    .setAccentColor(ACCENT_DARK)
    .addSectionComponents(section);

  return { components: [container], flags: [MessageFlags.IsComponentsV2] };
}

/**
 * Builds the classic EmbedBuilder Now Playing message with full-width banner image and 2 button rows.
 * Omits MessageFlags.IsComponentsV2 so Discord renders the embed and attached button rows cleanly.
 * @param {any} queue
 * @param {{ autoplay: boolean, twentyFourSeven: boolean }} settings
 * @param {number} elapsedMs
 * @param {boolean} isPaused
 * @param {string} botAvatarUrl
 */
function buildNowPlayingCard(queue, settings, elapsedMs, isPaused, botAvatarUrl) {
  const song = queue.currentSong;
  const author = song.author || 'YouTube';
  const durationWords = formatDurationWords(song.duration);
  const requesterText = song.requestedById
    ? `<@${song.requestedById}>`
    : song.requestedBy || 'Autoplay';

  const progress = buildProgressBar(elapsedMs, song.duration);
  const statusIcon = isPaused ? textIcon('pause') : textIcon('nowPlaying');
  const statusHeading = isPaused ? '**PAUSED**' : '**NOW PLAYING**';

  const bannerUrl = song.id
    ? `https://i.ytimg.com/vi/${song.id}/hqdefault.jpg`
    : song.thumbnail || botAvatarUrl;

  const filterLabel = (FFMPEG_FILTERS[queue.filter] || FFMPEG_FILTERS.off).label;
  const loopLabel =
    queue.loopMode === 'track' ? 'Track' : queue.loopMode === 'queue' ? 'Queue' : 'Off';

  const description = [
    `${statusIcon}${statusHeading}`,
    `${author} • \`${durationWords}\` • Requested by ${requesterText}`,
    '',
    progress,
  ].join('\n');

  const embed = new EmbedBuilder()
    .setColor(ACCENT_DARK)
    .setTitle(song.title || 'Unknown Title')
    .setURL(song.url)
    .setDescription(description)
    .setImage(bannerUrl)
    .setFooter({
      text: [
        `Queue: ${queue.songs.length}`,
        `Autoplay: ${settings.autoplay ? 'ON' : 'OFF'}`,
        `24/7: ${settings.twentyFourSeven ? 'ON' : 'OFF'}`,
        `Filter: ${filterLabel}`,
        loopLabel !== 'Off' ? `Loop: ${loopLabel}` : null,
      ]
        .filter(Boolean)
        .join(' • '),
    });

  const row1 = new ActionRowBuilder().addComponents(
    applyButtonIcon(
      new ButtonBuilder()
        .setCustomId('music_prev')
        .setStyle(ButtonStyle.Secondary)
        .setDisabled(queue.previousSongs.length === 0),
      'prev',
      'Prev'
    ),
    applyButtonIcon(
      new ButtonBuilder().setCustomId('music_pause').setStyle(ButtonStyle.Secondary),
      isPaused ? 'play' : 'pause',
      isPaused ? 'Play' : 'Pause'
    ),
    applyButtonIcon(
      new ButtonBuilder().setCustomId('music_skip').setStyle(ButtonStyle.Secondary),
      'skip',
      'Skip'
    ),
    applyButtonIcon(
      new ButtonBuilder().setCustomId('music_stop').setStyle(ButtonStyle.Secondary),
      'stop',
      'Stop'
    )
  );

  const row2 = new ActionRowBuilder().addComponents(
    applyButtonIcon(
      new ButtonBuilder().setCustomId('music_autoplay').setStyle(ButtonStyle.Secondary),
      'autoplay',
      'Autoplay'
    ),
    applyButtonIcon(
      new ButtonBuilder()
        .setCustomId('music_shuffle')
        .setStyle(ButtonStyle.Secondary)
        .setDisabled(queue.songs.length < 2),
      'shuffle',
      'Shuffle'
    ),
    applyButtonIcon(
      new ButtonBuilder().setCustomId('music_filter').setStyle(ButtonStyle.Secondary),
      'filter',
      'Filter'
    ),
    applyButtonIcon(
      new ButtonBuilder().setCustomId('music_fav').setStyle(ButtonStyle.Secondary),
      'fav',
      'Fav'
    )
  );

  return { embeds: [embed], components: [row1, row2] };
}

/**
 * Builds the classic EmbedBuilder Session Ended message (replaces Now Playing seamlessly).
 * @param {string} botAvatarUrl
 */
function buildSessionEndedCard(botAvatarUrl) {
  const embed = new EmbedBuilder()
    .setColor(ACCENT_DARK)
    .setTitle('Music session has ended')
    .setDescription(
      'Playback stopped and the queue is now empty. Start a new session anytime using `/play`.'
    )
    .setFooter({ text: 'Chaotic Music', iconURL: botAvatarUrl });

  return { embeds: [embed], components: [] };
}

module.exports = {
  ACCENT_DARK,
  ACCENT_PURPLE,
  ACCENT_ERROR,
  ACCENT_SUCCESS,
  EMOJIS,
  textIcon,
  applyButtonIcon,
  buildTextCard,
  buildQueuedCard,
  buildNowPlayingCard,
  buildSessionEndedCard,
};
