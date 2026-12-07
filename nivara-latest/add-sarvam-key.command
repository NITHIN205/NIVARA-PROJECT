#!/bin/bash
# Saves your Sarvam AI key in Vercel (encrypted) and redeploys NIVARA.
cd "$(dirname "$0")" || exit 1
export PATH="/opt/homebrew/bin:/usr/local/bin:$HOME/.npm-global/bin:$PATH"
if command -v vercel >/dev/null 2>&1; then V="vercel"; else V="npx --yes vercel@latest"; fi
echo ""
echo "=========================================================="
echo "  NIVARA — connect the Sarvam AI Indian voice"
echo "=========================================================="
echo ""
echo "1. Open https://dashboard.sarvam.ai  →  API Keys  →  copy your key"
echo "2. Paste it below (it stays hidden while you paste) and press Enter"
echo ""
read -rs -p "Sarvam API key: " KEY
echo ""
KEY="$(printf %s "$KEY" | tr -d '[:space:]')"
if [ -z "$KEY" ]; then echo "No key entered. Close this window and try again."; exit 1; fi
echo "Saving the key in Vercel (encrypted)…"
$V env rm SARVAM_API_KEY production -y >/dev/null 2>&1
printf %s "$KEY" | $V env add SARVAM_API_KEY production >/dev/null 2>&1 || { echo "❌ Could not save the key. Please tell Claude."; exit 1; }
unset KEY
echo "✅ Key saved. Deploying NIVARA with the new voice…"
$V --prod --yes
echo ""
echo "✅ All done! Open https://nivara-xi.vercel.app and click the chat button."
echo "You can close this window."
