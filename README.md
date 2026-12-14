# Lightweight-Discord-MusicBot

Lightweight, low-RAM Discord music bot powered by `discord.js` v14, `@discordjs/voice` (DAVE E2EE), `ffmpeg-static`, `opusscript`, `youtube-sr`, `spotify-url-info`, and `yt-dlp`. No external API keys or Lavalink server required.

## Quick Start

### Linux / Ubuntu / Debian VPS
```bash
chmod +x install.sh && ./install.sh
```
The installer checks Node.js (`>= 22.12.0`), downloads standalone `yt-dlp` (nightly) into `./bin/yt-dlp` and `bgutil-ytdlp-pot-provider` into `~/.yt-dlp/plugins/`, installs npm dependencies, sets up `data/` and `config.json`, and optionally starts the bot 24/7 with PM2.

### Windows
Double-click **`install.bat`** (or run `install.bat` in Command Prompt), then start the bot with:
```cmd
npm start
```

## Custom Monochrome Application Emojis

To replace the fallback text labels on player buttons and status cards with custom monochrome icons:

1. Open the [Discord Developer Portal](https://discord.com/developers/applications) and select your bot application.
2. Go to **Emojis** in the left sidebar and upload your monochrome icons (e.g., `now_playing`, `prev`, `play`, `pause`, `skip`, `stop`, `autoplay`, `shuffle`, `filter`, `fav`, `check`, `alert`).
3. Copy each emoji's `<:name:id>` string (or copy its Emoji ID and format it as `<:name:id>`).
4. Paste them into the `"emojis"` section of `config.json`:
   ```json
   "emojis": {
     "nowPlaying": "<:now_playing:123456789012345678>",
     "prev": "<:prev:123456789012345678>",
     "play": "<:play:123456789012345678>",
     "pause": "<:pause:123456789012345678>",
     "skip": "<:skip:123456789012345678>",
     "stop": "<:stop:123456789012345678>",
     "autoplay": "<:autoplay:123456789012345678>",
     "shuffle": "<:shuffle:123456789012345678>",
     "filter": "<:filter:123456789012345678>",
     "fav": "<:fav:123456789012345678>",
     "check": "<:check:123456789012345678>",
     "alert": "<:alert:123456789012345678>"
   }
   ```
5. Restart the bot (`npm start` or `pm2 restart chaotic-music-bot`).

## Slash Commands
- `/play <song>` — Search or play YouTube URLs, YouTube playlists, and Spotify links (with live autocomplete)
- `/queue [page]` — View the current track, upcoming queue, and active modes
- `/skip` — Instant skip (for requester or `<= 2` listeners) or majority Vote Skip (`>= 3` listeners)
- `/stop`, `/clear`, `/remove <position>` — Manage or stop the queue
- `/filter <mode>` — Apply `Bassboost`, `Nightcore`, `Slowed + Reverb`, `8D Audio`, `Karaoke`, or `Off` mid-track
- `/seek <position>` — Jump to a timestamp (`90` or `1:30`)
- `/favorite`, `/mixtape`, `/top [play]` — Personal favorites and server Top 10 tracks
- `/autoplay`, `/247`, `/debug` — Playback modes and diagnostics
