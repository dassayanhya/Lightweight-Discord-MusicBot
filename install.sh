#!/usr/bin/env bash
set -euo pipefail

# Color helpers
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
CYAN='\033[0;36m'
BOLD='\033[1m'
NC='\033[0m'

info()    { echo -e "${CYAN}[INFO]${NC} $1"; }
success() { echo -e "${GREEN}[OK]${NC} $1"; }
warn()    { echo -e "${YELLOW}[WARN]${NC} $1"; }
error()   { echo -e "${RED}[ERROR]${NC} $1"; }

echo -e "\n${BOLD}============================================${NC}"
echo -e "${BOLD}   Chaotic Music Bot - Linux/VPS Installer  ${NC}"
echo -e "${BOLD}============================================${NC}\n"

# ---------------------------------------------------------------------------
# Step 1 — System & Node.js Check
# ---------------------------------------------------------------------------
echo -e "${BOLD}Step 1/6: Checking system tools & Node.js (>= 22.12.0)...${NC}"

if ! command -v curl >/dev/null 2>&1 || ! command -v unzip >/dev/null 2>&1; then
  if command -v apt-get >/dev/null 2>&1; then
    info "Installing missing system packages (curl, unzip) via apt-get..."
    sudo apt-get update && sudo apt-get install -y curl unzip
  else
    error "Please install 'curl' and 'unzip' using your package manager, then re-run this script."
    exit 1
  fi
fi
success "curl and unzip are available."

check_node_version() {
  if ! command -v node >/dev/null 2>&1; then
    return 1
  fi
  node -e "
    const [maj, min] = process.versions.node.split('.').map(Number);
    process.exit(maj > 22 || (maj === 22 && min >= 12) ? 0 : 1);
  "
}

if ! check_node_version; then
  CURRENT_NODE=$(node -v 2>/dev/null || echo "not installed")
  warn "Node.js v22.12.0+ is required for @discordjs/voice DAVE encryption (found: ${CURRENT_NODE})."
  if command -v apt-get >/dev/null 2>&1; then
    read -r -p "Install Node.js 22 LTS via NodeSource now? (y/n): " INSTALL_NODE
    if [[ "${INSTALL_NODE,,}" == "y" ]]; then
      curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
      sudo apt-get install -y nodejs
      if ! check_node_version; then
        error "Node.js installation succeeded, but version is still below v22.12.0."
        exit 1
      fi
    else
      error "Please install Node.js v22.12.0+ (https://nodejs.org/) and re-run ./install.sh."
      exit 1
    fi
  else
    error "Please install Node.js v22.12.0+ (https://nodejs.org/) and re-run ./install.sh."
    exit 1
  fi
fi
success "Node.js $(node -v) detected."

# ---------------------------------------------------------------------------
# Step 2 — Install Standalone yt-dlp (Nightly Channel)
# ---------------------------------------------------------------------------
echo -e "\n${BOLD}Step 2/6: Installing standalone yt-dlp (nightly)...${NC}"
mkdir -p ./bin
curl -fsSL "https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp" -o ./bin/yt-dlp
chmod +x ./bin/yt-dlp
./bin/yt-dlp --update-to nightly || warn "yt-dlp nightly update returned a warning; continuing with downloaded binary."
success "yt-dlp installed at ./bin/yt-dlp ($(./bin/yt-dlp --version))."

# ---------------------------------------------------------------------------
# Step 3 — Install bgutil-ytdlp-pot-provider Plugin (No pip Required)
# ---------------------------------------------------------------------------
echo -e "\n${BOLD}Step 3/6: Installing bgutil-ytdlp-pot-provider plugin...${NC}"
mkdir -p "${HOME}/.yt-dlp/plugins"
curl -fsSL "https://github.com/Brainicism/bgutil-ytdlp-pot-provider/releases/latest/download/bgutil-ytdlp-pot-provider.zip" \
  -o "${HOME}/.yt-dlp/plugins/bgutil-ytdlp-pot-provider.zip"
success "Plugin saved to ${HOME}/.yt-dlp/plugins/bgutil-ytdlp-pot-provider.zip."

# ---------------------------------------------------------------------------
# Step 4 — Install Node.js Dependencies
# ---------------------------------------------------------------------------
echo -e "\n${BOLD}Step 4/6: Installing Node.js dependencies...${NC}"
npm install
success "All npm packages installed."

# ---------------------------------------------------------------------------
# Step 5 — Interactive Configuration & Persistent Storage Setup
# ---------------------------------------------------------------------------
echo -e "\n${BOLD}Step 5/6: Setting up data/ storage and config.json...${NC}"
mkdir -p ./data

if [[ ! -f ./data/guilds.json ]]; then
  echo "{}" > ./data/guilds.json
  success "Created ./data/guilds.json"
else
  info "./data/guilds.json already exists (kept intact)."
fi

if [[ ! -f ./data/users.json ]]; then
  echo "{}" > ./data/users.json
  success "Created ./data/users.json"
else
  info "./data/users.json already exists (kept intact)."
fi

if [[ ! -f ./cookies.txt ]]; then
  cat << 'EOF' > ./cookies.txt
# Netscape HTTP Cookie File
# Paste your exported YouTube cookies here if needed for datacenter IPs.
EOF
  success "Created placeholder ./cookies.txt"
else
  info "./cookies.txt already exists (kept intact)."
fi

if [[ ! -f ./config.json ]]; then
  echo ""
  read -r -p "Enter your Discord Bot Token (or press Enter to skip): " BOT_TOKEN
  read -r -p "Enter your Discord Client ID (or press Enter to skip): " CLIENT_ID

  BOT_TOKEN="${BOT_TOKEN:-YOUR_BOT_TOKEN}"
  CLIENT_ID="${CLIENT_ID:-YOUR_CLIENT_ID}"

  BOT_TOKEN="$BOT_TOKEN" CLIENT_ID="$CLIENT_ID" node -e '
    const fs = require("fs");
    const cfg = {
      token: process.env.BOT_TOKEN,
      clientId: process.env.CLIENT_ID,
      ytDlpPath: "./bin/yt-dlp",
      cookiesPath: "./cookies.txt",
      ytDlpArgs: [],
      maxHistorySize: 25,
      preferSoundCloud: true,
      debug: false,
      emojis: {
        nowPlaying: "<:now_playing:000000000000000000>",
        prev: "<:prev:000000000000000000>",
        play: "<:play:000000000000000000>",
        pause: "<:pause:000000000000000000>",
        skip: "<:skip:000000000000000000>",
        stop: "<:stop:000000000000000000>",
        autoplay: "<:autoplay:000000000000000000>",
        shuffle: "<:shuffle:000000000000000000>",
        filter: "<:filter:000000000000000000>",
        fav: "<:fav:000000000000000000>",
        check: "<:check:000000000000000000>",
        alert: "<:alert:000000000000000000>"
      }
    };
    fs.writeFileSync("config.json", JSON.stringify(cfg, null, 2) + "\n", "utf8");
  '
  success "Generated ./config.json"
else
  info "./config.json already exists (kept intact)."
fi

# ---------------------------------------------------------------------------
# Step 6 — Optional PM2 24/7 Process Setup
# ---------------------------------------------------------------------------
echo -e "\n${BOLD}Step 6/6: Optional PM2 24/7 background setup...${NC}"
read -r -p "Do you want to install PM2 and start the bot in the background for 24/7 uptime? (y/n): " USE_PM2

if [[ "${USE_PM2,,}" == "y" ]]; then
  if ! command -v pm2 >/dev/null 2>&1; then
    info "Installing PM2 globally..."
    npm install -g pm2
  fi
  if pm2 describe chaotic-music-bot >/dev/null 2>&1; then
    pm2 restart chaotic-music-bot
  else
    pm2 start index.js --name chaotic-music-bot
  fi
  pm2 save || true
  success "Bot started under PM2 as 'chaotic-music-bot'! Use 'pm2 logs chaotic-music-bot' to view logs."
else
  echo -e "\n${GREEN}Setup complete!${NC} Start the bot anytime with: ${BOLD}npm start${NC}"
fi
