#!/bin/bash
# Connects Fast2SMS to NIVARA for a 5-SMS demo, then deploys. Double-click to run.
cd "$(dirname "$0")" || exit 1
export PATH="/opt/homebrew/bin:/usr/local/bin:$HOME/.npm-global/bin:$PATH"
if command -v vercel >/dev/null 2>&1; then V="vercel"; else V="npx --yes vercel@latest"; fi
stop() { echo "$1 Close this window and try again."; exit 1; }
echo ""
echo "=========================================================="
echo "  NIVARA — connect SMS (stops after 5 messages)"
echo "=========================================================="
echo ""
read -r -p "1. Email of your NIVARA account: " MAIL
MAIL="$(printf %s "$MAIL" | tr -d '[:space:]')"
case "$MAIL" in *@*.*) ;; *) stop "That is not an email address.";; esac
read -r -p "2. Mobile number that gets the SMS (10 digits): " TO
TO="$(printf %s "$TO" | tr -cd '0-9')"
[ "${#TO}" -eq 12 ] && TO="${TO#91}"
[ "${#TO}" -eq 11 ] && TO="${TO#0}"
printf %s "$TO" | grep -Eq '^[6-9][0-9]{9}$' || stop "That is not a 10-digit Indian mobile number."
read -rs -p "3. Fast2SMS API key (stays hidden while you paste): " KEY
echo ""
KEY="$(printf %s "$KEY" | tr -d '[:space:]')"
[ "${#KEY}" -ge 20 ] || stop "That key looks too short."
echo "Saving in Vercel (encrypted)…"
save() {
  $V env rm "$1" production -y >/dev/null 2>&1
  printf %s "$2" | $V env add "$1" production >/dev/null 2>&1 || { echo "❌ Could not save $1. Please tell Claude."; exit 1; }
}
save NIVARA_SMS_ACCOUNT "$MAIL"
save NIVARA_SMS_TO "$TO"
save FAST2SMS_API_KEY "$KEY"
unset KEY
echo "✅ Saved. Deploying NIVARA…"
$V --prod --yes || { echo "❌ Deploy failed. Send this window to Claude."; exit 1; }
echo ""
echo "✅ All done! Open https://nivara-xi.vercel.app/my-reports.html"
echo "You can close this window."
