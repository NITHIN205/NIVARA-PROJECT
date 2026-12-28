#!/bin/bash
# Turns on NIVARA messages to your own iPhone. Double-click once: from then on
# they are sent in the background whenever this Mac is on, also after a restart.
cd "$(dirname "$0")" || exit 1
export PATH="/opt/homebrew/bin:/usr/local/bin:$HOME/.npm-global/bin:$PATH"
NAME="app.nivara.imessage"
PLIST="$HOME/Library/LaunchAgents/$NAME.plist"
LOG="$PWD/.vercel/imessage.log"
clear
echo "=========================================================="
echo "  NIVARA — automatic messages to your iPhone"
echo "=========================================================="
echo ""
NODE="$(command -v node)" || { echo "❌ Node was not found. Please tell Claude."; exit 1; }
launchctl bootout "gui/$UID/$NAME" >/dev/null 2>&1
pkill -f scripts/imessage-updates.cjs >/dev/null 2>&1
sleep 1
mkdir -p "$HOME/Library/LaunchAgents"
: > "$LOG"
cat > "$PLIST" <<END
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>$NAME</string>
<key>ProgramArguments</key><array><string>$NODE</string><string>$PWD/scripts/imessage-updates.cjs</string></array>
<key>RunAtLoad</key><true/>
<key>KeepAlive</key><true/>
<key>ThrottleInterval</key><integer>30</integer>
<key>StandardOutPath</key><string>$LOG</string>
<key>StandardErrorPath</key><string>$LOG</string>
</dict></plist>
END
launchctl bootstrap "gui/$UID" "$PLIST" || { echo "❌ Could not start. Send this window to Claude."; exit 1; }
echo "If your Mac asks to let \"node\" control Messages, click OK."
echo ""
for _ in $(seq 1 60); do grep -q "Watching" "$LOG" && break; sleep 1; done
cat "$LOG"
echo ""
if grep -q "Messages can be used" "$LOG"; then
  echo "✅ It is on. You can close this window: messages keep coming."
else
  echo "⏳ Waiting for your OK. Click OK on the question from your Mac."
fi
