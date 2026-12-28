#!/bin/bash
# Connects a Gmail address to NIVARA for status emails, then deploys. Double-click to run.
cd "$(dirname "$0")" || exit 1
export PATH="/opt/homebrew/bin:/usr/local/bin:$HOME/.npm-global/bin:$PATH"
if command -v vercel >/dev/null 2>&1; then V="vercel"; else V="npx --yes vercel@latest"; fi
echo ""
echo "=========================================================="
echo "  NIVARA — connect Gmail for status emails"
echo "=========================================================="
echo ""
echo "1. Turn on 2-Step Verification for the Gmail account"
echo "2. Open https://myaccount.google.com/apppasswords"
echo "3. Create an app password named NIVARA and copy the 16 letters"
echo "   (This is NOT your normal Gmail password.)"
echo ""
read -r -p "Gmail address (press Enter for nivaracity.app@gmail.com): " MAIL
MAIL="${MAIL:-nivaracity.app@gmail.com}"
MAIL="$(printf %s "$MAIL" | tr -d '[:space:]')"
case "$MAIL" in *@*.*) ;; *) echo "That is not an email address. Close this window and try again."; exit 1;; esac
read -rs -p "App password (stays hidden while you paste): " PASS
echo ""
PASS="$(printf %s "$PASS" | tr -d '[:space:]')"
if [ "${#PASS}" -ne 16 ]; then echo "An app password has exactly 16 letters. Close this window and try again."; exit 1; fi
echo "Saving in Vercel (encrypted)…"
save() {
  $V env rm "$1" production -y >/dev/null 2>&1
  printf %s "$2" | $V env add "$1" production >/dev/null 2>&1 || { echo "❌ Could not save $1. Please tell Claude."; exit 1; }
}
save NIVARA_MAIL_USER "$MAIL"
save NIVARA_MAIL_PASS "$PASS"
unset PASS
echo "✅ Saved. Deploying NIVARA…"
$V --prod --yes || { echo "❌ Deploy failed. Send this window to Claude."; exit 1; }
echo ""
echo "✅ All done! NIVARA now sends emails from $MAIL."
echo "You can close this window."
