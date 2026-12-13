@echo off
setlocal EnableDelayedExpansion
cd /d "%~dp0"

echo.
echo ============================================
echo    Chaotic Music Bot - Windows Installer
echo ============================================
echo.

:: Step 1 — Check Node.js (>= 22.12.0)
echo [1/5] Checking Node.js ^(v22.12.0+^)...
where node >nul 2>&1
if errorlevel 1 (
    echo [ERROR] Node.js is not installed. Please install Node.js 22 LTS+ from https://nodejs.org/
    pause
    exit /b 1
)

node -e "const [maj, min] = process.versions.node.split('.').map(Number); process.exit(maj > 22 || (maj === 22 && min >= 12) ? 0 : 1);"
if errorlevel 1 (
    for /f "delims=" %%v in ('node -v') do set NODE_VER=%%v
    echo [ERROR] Node.js v22.12.0 or higher is required for @discordjs/voice DAVE encryption. Found: !NODE_VER!
    echo         Download the latest Node.js 22 LTS from https://nodejs.org/
    pause
    exit /b 1
)
for /f "delims=" %%v in ('node -v') do echo [OK] Node.js %%v detected.

:: Step 2 — Download yt-dlp.exe (Nightly)
echo.
echo [2/5] Downloading standalone yt-dlp.exe and updating to nightly...
if not exist "bin" mkdir "bin"
powershell -NoProfile -ExecutionPolicy Bypass -Command "Invoke-WebRequest -Uri 'https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp.exe' -OutFile 'bin\yt-dlp.exe'"
if errorlevel 1 (
    echo [ERROR] Failed to download yt-dlp.exe.
    pause
    exit /b 1
)
".\bin\yt-dlp.exe" --update-to nightly
echo [OK] yt-dlp.exe ready at .\bin\yt-dlp.exe

:: Step 3 — Download bgutil-ytdlp-pot-provider plugin
echo.
echo [3/5] Installing bgutil-ytdlp-pot-provider plugin...
set "PLUGIN_DIR=%USERPROFILE%\.yt-dlp\plugins"
if not exist "%PLUGIN_DIR%" mkdir "%PLUGIN_DIR%"
powershell -NoProfile -ExecutionPolicy Bypass -Command "Invoke-WebRequest -Uri 'https://github.com/Brainicism/bgutil-ytdlp-pot-provider/releases/latest/download/bgutil-ytdlp-pot-provider.zip' -OutFile '%PLUGIN_DIR%\bgutil-ytdlp-pot-provider.zip'"
if errorlevel 1 (
    echo [WARN] Could not download bgutil-ytdlp-pot-provider.zip. Continuing...
) else (
    echo [OK] Plugin saved to %PLUGIN_DIR%\bgutil-ytdlp-pot-provider.zip
)

:: Step 4 — Install Node.js dependencies
echo.
echo [4/5] Installing Node.js dependencies...
call npm install
if errorlevel 1 (
    echo [ERROR] npm install failed.
    pause
    exit /b 1
)
echo [OK] Dependencies installed.

:: Step 5 — Persistent storage & config.json
echo.
echo [5/5] Setting up data\ storage and config.json...
if not exist "data" mkdir "data"
if not exist "data\guilds.json" echo {} > "data\guilds.json"
if not exist "data\users.json" echo {} > "data\users.json"

if not exist "cookies.txt" (
    > "cookies.txt" echo # Netscape HTTP Cookie File
    >> "cookies.txt" echo # Paste your exported YouTube cookies here if needed.
)

if not exist "config.json" (
    echo.
    set /p "BOT_TOKEN=Enter your Discord Bot Token (or press Enter to skip): "
    set /p "CLIENT_ID=Enter your Discord Client ID (or press Enter to skip): "
    if "!BOT_TOKEN!"=="" set "BOT_TOKEN=YOUR_BOT_TOKEN"
    if "!CLIENT_ID!"=="" set "CLIENT_ID=YOUR_CLIENT_ID"

    node -e "const fs = require('fs'); const cfg = { token: process.env.BOT_TOKEN, clientId: process.env.CLIENT_ID, ytDlpPath: './bin/yt-dlp.exe', cookiesPath: './cookies.txt', ytDlpArgs: [], maxHistorySize: 25, preferSoundCloud: true, debug: false, emojis: { nowPlaying: '<:now_playing:000000000000000000>', prev: '<:prev:000000000000000000>', play: '<:play:000000000000000000>', pause: '<:pause:000000000000000000>', skip: '<:skip:000000000000000000>', stop: '<:stop:000000000000000000>', autoplay: '<:autoplay:000000000000000000>', shuffle: '<:shuffle:000000000000000000>', filter: '<:filter:000000000000000000>', fav: '<:fav:000000000000000000>', check: '<:check:000000000000000000>', alert: '<:alert:000000000000000000>' } }; fs.writeFileSync('config.json', JSON.stringify(cfg, null, 2) + '\n', 'utf8');"
    echo [OK] Generated config.json
) else (
    echo [INFO] config.json already exists ^(kept intact^).
)

echo.
echo ============================================
echo   Setup complete! Run 'npm start' to launch.
echo ============================================
echo.
pause
