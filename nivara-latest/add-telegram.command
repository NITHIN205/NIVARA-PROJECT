#!/bin/bash
# Connects a Telegram bot to NIVARA for chosen accounts, then deploys. Double-click to run.
cd "$(dirname "$0")" || exit 1
export PATH="/opt/homebrew/bin:/usr/local/bin:$HOME/.npm-global/bin:$PATH"
if command -v vercel >/dev/null 2>&1; then V="vercel"; else V="npx --yes vercel@latest"; fi
stop() { echo "$1 Close this window and try again."; exit 1; }
echo ""
echo "=========================================================="
echo "  NIVARA — connect Telegram (free messages)"
echo "=========================================================="
echo ""
read -r -p "1. Email of your NIVARA account: " A
A="$(printf %s "$A" | tr -d '[:space:],')"
case "$A" in *@*.*) ;; *) stop "That is not an email address.";; esac
echo "   Up to 2 people can connect to that account."
read -r -p "2. A second NIVARA account (or just press Enter): " B
B="$(printf %s "$B" | tr -d '[:space:],')"
if [ -n "$B" ]; then case "$B" in *@*.*) A="$A,$B" ;; *) stop "That is not an email address.";; esac; fi
read -rs -p "3. Bot token from BotFather (stays hidden while you paste): " KEY
echo ""
KEY="$(printf %s "$KEY" | tr -d '[:space:]')"
printf %s "$KEY" | grep -Eq '^[0-9]+:[A-Za-z0-9_-]{30,}$' || stop "That does not look like a bot token. It has numbers, a colon, then letters."
echo "Saving in Vercel (encrypted)…"
save() {
  $V env rm "$1" production -y >/dev/null 2>&1
  printf %s "$2" | $V env add "$1" production >/dev/null 2>&1 || { echo "❌ Could not save $1. Please tell Claude."; exit 1; }
}
save NIVARA_TELEGRAM_ACCOUNTS "$A"
save NIVARA_TELEGRAM_TOKEN "$KEY"
unset KEY
echo "✅ Saved. Deploying NIVARA…"
$V --prod --yes || { echo "❌ Deploy failed. Send this window to Claude."; exit 1; }
echo ""
echo "✅ All done! Open https://nivara-xi.vercel.app/my-reports.html and press \"Connect Telegram\"."
echo "You can close this window."
