#!/bin/bash
# Saves your Google AI Studio key in Vercel (encrypted) and redeploys NIVARA.
cd "$(dirname "$0")" || exit 1
export PATH="/opt/homebrew/bin:/usr/local/bin:$HOME/.npm-global/bin:$PATH"
if command -v vercel >/dev/null 2>&1; then V="vercel"; else V="npx --yes vercel@latest"; fi
echo ""
echo "=========================================================="
echo "  NIVARA: connect the natural Google Gemini voice"
echo "=========================================================="
echo ""
echo "Paste your key from https://aistudio.google.com below and press Enter."
echo "Nothing will show while you paste. That is normal."
echo ""
read -rs -p "Gemini API key: " KEY
echo ""
KEY="$(printf %s "$KEY" | tr -cd 'A-Za-z0-9._-')"
if [ -z "$KEY" ]; then echo "No key entered. Close this window and try again."; exit 1; fi
echo "Checking the key with Google..."
LIST=".vercel/gemini-voices.json" # voice names only, never the key
CODE="$(printf 'header = "x-goog-api-key: %s"\n' "$KEY" | curl -sS -K - -o "$LIST" -w '%{http_code}' \
  'https://generativelanguage.googleapis.com/v1beta/voices?language_code=en-IN&gender=female&page_size=200')"
if [ "$CODE" != "200" ]; then
  unset KEY
  echo "❌ Google did not accept the key (code $CODE). Copy it again and retry, or tell Claude this code."
  exit 1
fi
echo "✅ Key works. Saving it in Vercel (encrypted)..."
$V env rm NIVARA_GEMINI_TTS_KEY production -y >/dev/null 2>&1
printf %s "$KEY" | $V env add NIVARA_GEMINI_TTS_KEY production >/dev/null 2>&1 || { unset KEY; echo "❌ Could not save the key. Please tell Claude."; exit 1; }
unset KEY
echo "✅ Saved. Publishing NIVARA with the new voice..."
if $V --prod --yes; then
  echo ""
  echo "✅ All done! Open https://nivara-xi.vercel.app and click the chat button."
else
  echo "❌ The key is saved but publishing failed. Please tell Claude."
fi
echo "You can close this window."
