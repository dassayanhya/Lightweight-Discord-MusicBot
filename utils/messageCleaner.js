const storage = require('./storage');

/**
 * Safely deletes a Discord Message or Interaction reply without throwing.
 * @param {any} target
 */
async function safeDelete(target) {
  if (!target) return;
  try {
    if (typeof target.deleteReply === 'function') {
      await target.deleteReply().catch(() => {});
      return;
    }
    if (typeof target.delete === 'function') {
      await target.delete().catch(() => {});
    }
  } catch {
    // Ignore missing message, missing permissions, or already-deleted errors.
  }
}

/**
 * Schedules a non-blocking deletion of a Message or Interaction reply.
 * @param {any} target
 * @param {number} delayMs
 */
function scheduleDelete(target, delayMs = 10_000) {
  if (!target) return null;
  const timer = setTimeout(() => {
    safeDelete(target);
  }, delayMs);

  if (typeof timer.unref === 'function') {
    timer.unref();
  }
  return timer;
}

/**
 * Sends a temporary message to a text channel and schedules its deletion.
 * @param {import('discord.js').TextBasedChannel | null | undefined} channel
 * @param {any} payload
 * @param {number} delayMs
 */
async function sendTemp(channel, payload, delayMs = 10_000) {
  if (!channel || typeof channel.send !== 'function') return null;
  try {
    const msg = await channel.send(payload);
    scheduleDelete(msg, delayMs);
    return msg;
  } catch {
    return null;
  }
}

/**
 * Deletes any previous Now Playing message on the queue, assigns the new one,
 * and persists lastNowPlayingMessageId + textChannelId in data/guilds.json.
 * Pass `null` as `message` to clear and delete the existing Now Playing card.
 * @param {any} queue
 * @param {import('discord.js').Message | null} message
 */
async function setNowPlayingMessage(queue, message) {
  if (!queue) return;

  const prev = queue.nowPlayingMessage;
  queue.nowPlayingMessage = message || null;

  if (prev && prev.id !== message?.id) {
    await safeDelete(prev);
  }

  storage.updateGuildSettings(queue.guildId, {
    lastNowPlayingMessageId: message?.id || null,
    textChannelId: message?.channelId || queue.textChannelId || null,
  });
}

/**
 * Deletes leftover Now Playing cards from before a bot restart across all guilds.
 * @param {import('discord.js').Client} client
 */
async function cleanupOrphanedCards(client) {
  const allSettings = storage.getAllGuildSettings();

  for (const [guildId, settings] of Object.entries(allSettings)) {
    const { lastNowPlayingMessageId, textChannelId } = settings;
    if (!lastNowPlayingMessageId || !textChannelId) continue;

    try {
      const channel = await client.channels.fetch(textChannelId).catch(() => null);
      if (channel && channel.isTextBased()) {
        const msg = await channel.messages.fetch(lastNowPlayingMessageId).catch(() => null);
        if (msg) {
          await safeDelete(msg);
        }
      }
    } catch {
      // Ignore missing channel/message/permissions.
    }

    storage.updateGuildSettings(guildId, { lastNowPlayingMessageId: null });
  }
}

module.exports = {
  safeDelete,
  scheduleDelete,
  sendTemp,
  setNowPlayingMessage,
  cleanupOrphanedCards,
};
