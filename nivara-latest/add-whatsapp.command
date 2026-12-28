#!/bin/bash
# Connects Meta's free WhatsApp test number to NIVARA, then deploys. Double-click to run.
cd "$(dirname "$0")" || exit 1
export PATH="/opt/homebrew/bin:/usr/local/bin:$HOME/.npm-global/bin:$PATH"
if command -v vercel >/dev/null 2>&1; then V="vercel"; else V="npx --yes vercel@latest"; fi
GRAPH="https://graph.facebook.com/v24.0"
stop() { echo "❌ $1 Close this window and try again."; exit 1; }
phone() { # prints the 10 digits, or nothing
  local n; n="$(printf %s "$1" | tr -cd '0-9')"
  [ "${#n}" -eq 12 ] && n="${n#91}"
  [ "${#n}" -eq 11 ] && n="${n#0}"
  printf %s "$n" | grep -E '^[6-9][0-9]{9}$'
}
# The token goes to curl on its input, so it never shows in the list of running programs.
meta() { printf 'header = "Authorization: Bearer %s"\n' "$TOKEN" | curl -sS --max-time 30 -K - "$@"; }
echo ""
echo "=========================================================="
echo "  NIVARA — connect WhatsApp (Meta's free test number)"
echo "=========================================================="
echo ""
read -r -p "1. Email of your NIVARA account: " MAIL
MAIL="$(printf %s "$MAIL" | tr -d '[:space:]')"
case "$MAIL" in *@*.*) ;; *) stop "That is not an email address.";; esac
read -r -p "2. WhatsApp number (10 digits): " A
A="$(phone "$A")"; [ -n "$A" ] || stop "That is not a 10-digit Indian mobile number."
read -r -p "3. Phone Number ID (press Enter for 1449256601615281): " PID
PID="${PID:-1449256601615281}"
PID="$(printf %s "$PID" | tr -d '[:space:]')"
printf %s "$PID" | grep -Eq '^[0-9]{8,}$' || stop "The Phone number ID is a long number."
read -r -p "4. Messaging account ID (press Enter for 1844193669964102): " WABA
WABA="${WABA:-1844193669964102}"
WABA="$(printf %s "$WABA" | tr -d '[:space:]')"
printf %s "$WABA" | grep -Eq '^[0-9]{8,}$' || stop "The Business Account ID is a long number."
read -rs -p "5. Access token (stays hidden while you paste): " TOKEN
echo ""
TOKEN="$(printf %s "$TOKEN" | tr -d '[:space:]')"
printf %s "$TOKEN" | grep -Eq '^[A-Za-z0-9_-]{50,}$' || stop "That does not look like an access token."
echo "Checking with Meta…"
R="$(meta "$GRAPH/$PID?fields=id")"
case "$R" in *'"error"'*) echo "$R" | sed -n 's/.*"message":"\([^"]*\)".*/   Meta says: \1/p'; stop "Meta did not accept the token or the Phone number ID.";; *"$PID"*) echo "✅ Meta accepted it.";; *) stop "Could not reach Meta.";; esac
R="$(meta -H 'Content-Type: application/json' -d '{"name":"nivara_report_update","language":"en","category":"UTILITY","components":[{"type":"BODY","text":"There is an update on your NIVARA report. Status: {{1}}. Report: {{2}}. Details: {{3}} Please open My reports in NIVARA to see more.","example":{"body_text":[["Repair work has started","Deep pothole near bus stop (NVR-7K2QX)","S. Nair has started work on your report."]]}}]}' "$GRAPH/$WABA/message_templates")"
case "$R" in
  *'"status"'*) echo "✅ Message text sent to Meta for approval.";;
  *"already exists"*|*2388024*|*2388023*) echo "✅ Message text was already there.";;
  *) echo "⚠️  Meta did not take the message text. Send this line to Claude:"; echo "$R" | cut -c1-400;;
esac
echo "Saving in Vercel (encrypted)…"
save() {
  $V env rm "$1" production -y >/dev/null 2>&1
  printf %s "$2" | $V env add "$1" production >/dev/null 2>&1 || { echo "❌ Could not save $1. Please tell Claude."; exit 1; }
}
save NIVARA_WHATSAPP_ACCOUNT "$MAIL"
save NIVARA_WHATSAPP_TO "$A"
save NIVARA_WHATSAPP_PHONE_ID "$PID"
save NIVARA_WHATSAPP_TOKEN "$TOKEN"
unset TOKEN
echo "✅ Saved. Deploying NIVARA…"
$V --prod --yes || { echo "❌ Deploy failed. Send this window to Claude."; exit 1; }
echo ""
echo "✅ All done! Open https://nivara-xi.vercel.app/my-reports.html and press \"Send a test\"."
echo "You can close this window."
