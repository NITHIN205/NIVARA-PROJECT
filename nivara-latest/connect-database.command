#!/bin/bash
# Connects NIVARA to its shared database (Upstash Redis) and publishes the site.
cd "$(dirname "$0")" || exit 1
export PATH="/opt/homebrew/bin:/usr/local/bin:$HOME/.npm-global/bin:$PATH"
if command -v vercel >/dev/null 2>&1; then V="vercel"; else V="npx --yes vercel@latest"; fi
echo ""
echo "=========================================================="
echo "  NIVARA: connect the shared report database"
echo "=========================================================="
echo ""
echo "On your Upstash database page, find the Connect box (REST tab) and press"
echo "its copy button. Paste here (Cmd+V), then press Enter."
echo ""
echo "Nothing shows while you paste. That is normal: it keeps the token hidden."
echo ""
# Accepts the two copied lines together, or the two values one after the other.
clean() { printf %s "$1" | sed -E 's/^[[:space:]]*(export[[:space:]]+)?[A-Z_]+=//' | tr -d "\"'[:space:]"; }
URL=""; TOKEN=""
trap 'stty echo 2>/dev/null' EXIT
stty -echo 2>/dev/null
while [ -z "$URL" ] || [ -z "$TOKEN" ]; do
  IFS= read -r LINE || [ -n "$LINE" ] || break
  VALUE="$(clean "$LINE")"
  [ -z "$VALUE" ] && continue
  if [[ "$VALUE" == https://* ]]; then
    URL="${VALUE%/}"; [ -z "$TOKEN" ] && echo "✓ Address received. If nothing more happens, press Enter or paste the token."
  else
    TOKEN="$VALUE"; [ -z "$URL" ] && echo "✓ Token received. Now paste the address (it starts with https://)."
  fi
done
unset LINE VALUE
stty echo 2>/dev/null
echo ""
if ! [[ "$URL" =~ ^https://[A-Za-z0-9.-]+\.upstash\.io$ ]]; then
  echo "❌ The address should look like https://something.upstash.io. Close this window and try again."; exit 1
fi
if [ -z "$TOKEN" ]; then echo "❌ No token entered. Close this window and try again."; exit 1; fi
echo "Testing the database (write, read, delete)..."
ask() { printf 'header = "Authorization: Bearer %s"\n' "$TOKEN" | curl -sS -m 20 -K - "$URL/$1" 2>&1; }
W="$(ask set/nivara:connection-test/ok/EX/60)"; R="$(ask get/nivara:connection-test)"; ask del/nivara:connection-test >/dev/null
if [[ "$W" != *'"OK"'* || "$R" != *'"ok"'* ]]; then
  echo "❌ The database did not accept that."
  echo "   Use the normal token, not the read-only one, and check both values are from the same database."
  echo "   Answer: $(printf %s "$W" | head -c 160)"
  exit 1
fi
echo "✅ Database works. Saving it in Vercel (encrypted)..."
save() {
  $V env rm "$1" production -y >/dev/null 2>&1
  printf %s "$2" | $V env add "$1" production >/dev/null 2>&1 || { echo "❌ Could not save $1. Please tell Claude."; exit 1; }
}
save UPSTASH_REDIS_REST_URL "$URL"
save UPSTASH_REDIS_REST_TOKEN "$TOKEN"
unset TOKEN
echo "✅ Saved. Publishing NIVARA..."
if $V --prod --yes; then
  echo ""
  echo "✅ All done! Reports are now shared between devices."
else
  echo "❌ The database is saved but publishing failed. Please tell Claude."
fi
echo "You can close this window."
