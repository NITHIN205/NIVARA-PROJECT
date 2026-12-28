#!/bin/bash
# Turns off the automatic NIVARA messages to your iPhone.
NAME="app.nivara.imessage"
launchctl bootout "gui/$UID/$NAME" >/dev/null 2>&1
rm -f "$HOME/Library/LaunchAgents/$NAME.plist"
pkill -f scripts/imessage-updates.cjs >/dev/null 2>&1
echo "✅ Automatic messages are off. Double-click start-imessage.command to turn them on again."
echo "You can close this window."
