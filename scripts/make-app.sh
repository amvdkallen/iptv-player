#!/bin/bash
# Bouwt ~/Applications/IPTV-player.app: één klik start de server en opent de player in een eigen venster.
set -euo pipefail
PROJECT="$(cd "$(dirname "$0")/.." && pwd)"
APP="${1:-$HOME/Applications/IPTV-player.app}"
TMP="$(mktemp -d)"
rm -rf "$APP"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources"

cat > "$APP/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleName</key><string>IPTV-player</string>
  <key>CFBundleDisplayName</key><string>IPTV-player</string>
  <key>CFBundleIdentifier</key><string>local.iptv-player</string>
  <key>CFBundleVersion</key><string>1.0</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleExecutable</key><string>iptv-player</string>
  <key>CFBundleIconFile</key><string>AppIcon</string>
  <key>LSUIElement</key><true/>
</dict></plist>
PLIST

cat > "$APP/Contents/MacOS/iptv-player" <<SCRIPT
#!/bin/bash
# Start de IPTV-player: server (als die nog niet draait) + eigen Chrome-venster.
PROJECT="$PROJECT"
SCRIPT
cat >> "$APP/Contents/MacOS/iptv-player" <<'SCRIPT'
PORT=8765
URL="http://127.0.0.1:$PORT"
LOG="$HOME/Library/Logs/iptv-player.log"
PROFILE="$HOME/Library/Application Support/IPTV-player/browser-profile"
alert() { osascript -e "display alert \"IPTV-player\" message \"$1\" as critical" >/dev/null; }

NODE=""
for n in /opt/homebrew/opt/node@22/bin/node /opt/homebrew/bin/node /usr/local/bin/node "$(command -v node 2>/dev/null)"; do
  [ -n "$n" ] && [ -x "$n" ] && NODE="$n" && break
done
[ -z "$NODE" ] && { alert "Node.js niet gevonden. Installeer het met: brew install node"; exit 1; }
[ -d "$PROJECT" ] || { alert "Projectmap $PROJECT niet gevonden."; exit 1; }
if [ ! -d "$PROJECT/node_modules" ]; then
  (cd "$PROJECT" && PATH="$(dirname "$NODE"):$PATH" npm install >>"$LOG" 2>&1) || { alert "npm install mislukt, zie $LOG"; exit 1; }
fi

# Draait het venster al? Dan alleen naar voren halen.
if pgrep -f -- "--user-data-dir=$PROFILE" >/dev/null; then
  open -a "Google Chrome" 2>/dev/null; exit 0
fi

SERVER_PID=""
if ! curl -fs -o /dev/null --max-time 1 "$URL/api/status"; then
  cd "$PROJECT"
  "$NODE" server.js >>"$LOG" 2>&1 &
  SERVER_PID=$!
  for _ in $(seq 1 50); do curl -fs -o /dev/null --max-time 1 "$URL/api/status" && break; sleep 0.1; done
  curl -fs -o /dev/null --max-time 1 "$URL/api/status" || { alert "Server start niet, zie $LOG"; kill $SERVER_PID 2>/dev/null; exit 1; }
fi

BROWSER=""
for b in "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" \
         "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser"; do
  [ -x "$b" ] && BROWSER="$b" && break
done
if [ -n "$BROWSER" ]; then
  mkdir -p "$PROFILE"
  # Blijft lopen tot je het venster afsluit (Cmd+Q); daarna stopt de server ook.
  "$BROWSER" --user-data-dir="$PROFILE" --app="$URL" --no-first-run --no-default-browser-check \
    --autoplay-policy=no-user-gesture-required --window-size=1440,900 >/dev/null 2>&1
else
  open "$URL"
  [ -n "$SERVER_PID" ] && wait $SERVER_PID
fi
[ -n "$SERVER_PID" ] && kill $SERVER_PID 2>/dev/null
exit 0
SCRIPT
chmod +x "$APP/Contents/MacOS/iptv-player"

# Icoon
if swift "$PROJECT/scripts/icon.swift" "$TMP/icon.png" 2>/dev/null; then
  mkdir -p "$TMP/AppIcon.iconset"
  for s in 16 32 128 256 512; do
    sips -z $s $s "$TMP/icon.png" --out "$TMP/AppIcon.iconset/icon_${s}x${s}.png" >/dev/null
    sips -z $((s*2)) $((s*2)) "$TMP/icon.png" --out "$TMP/AppIcon.iconset/icon_${s}x${s}@2x.png" >/dev/null
  done
  iconutil -c icns "$TMP/AppIcon.iconset" -o "$APP/Contents/Resources/AppIcon.icns"
fi
rm -rf "$TMP"
touch "$APP"
echo "Klaar: $APP"
