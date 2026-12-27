#!/bin/bash
# Records NIVARA's fixed spoken lines once, in the site's voice, through the
# live site. Skips anything already recorded, and waits when Google's voice
# service is over its limit. Then run scripts/build-voice.py.
cd "$(dirname "$0")/assets/voice/raw/assistant-10" || exit 1
SITE=https://nivara-xi.vercel.app/api/tts
have() { [ -s "$1.pcm" ] || [ -s "$1.wav" ]; }
post() { # name, request
  type=$(curl -s -m 90 -o "$1.part" -w "%{content_type}" -H "Content-Type: application/json" --data "$2" "$SITE")
  case "$type" in
    audio/L16*) mv "$1.part" "$1.pcm";;
    audio/wav*) mv "$1.part" "$1.wav";;
    *) echo "$(date +%H:%M) waiting for $1"; return 1;;
  esac
  echo "$(date +%H:%M) saved $1"
}
for round in $(seq 1 250); do
  left=0
  have c-welcome || { post c-welcome '{"text": "Hi! I\u0027m the Nivara Guide. Ask me anything about this website, what each page and section shows, how features and calculations work, what a number or button means, or how to report and track an issue. I can answer in your language.", "stream": true, "voice": "en-in-assistant-10"}' || left=1; sleep 40; }
  have dup-short || { post dup-short '{"text": "Duplicate report detected!  Report submitted successfully!  This civic issue report has been successfully submitted with this reference number.  Thank you!  Please try reporting a new issue, like another streetlight that isn\u0027t working.  Report saved on this phone.  There is no internet right now. This civic issue report will be sent by itself when the internet is back and NIVARA is open. Please keep this reference number.", "stream": true, "voice": "en-in-assistant-10"}' || left=1; sleep 40; }
  have dup-id || { post dup-id '{"text": "This pothole has already been reported with this reference number.  This road damage has already been reported with this reference number.  This streetlight problem has already been reported with this reference number.  This garbage problem has already been reported with this reference number.  This drainage problem has already been reported with this reference number.  This water leak has already been reported with this reference number.  This sidewalk problem has already been reported with this reference number.  This traffic signal problem has already been reported with this reference number.  This public toilet problem has already been reported with this reference number.  This park problem has already been reported with this reference number.  This accessibility problem has already been reported with this reference number.  This issue has already been reported with this reference number.", "stream": true, "voice": "en-in-assistant-10"}' || left=1; sleep 40; }
  have dup-next || { post dup-next '{"text": "Please try reporting a new issue, like another pothole on a different road.  Please try reporting a new issue, like a damaged stretch on a different road.  Please try reporting a new issue, like an overflowing bin in a different spot.  Please try reporting a new issue, like a blocked drain in a different spot.  Please try reporting a new issue, like a leaking pipe in a different spot.  Please try reporting a new issue, like a broken footpath in a different spot.  Please try reporting a new issue, like a faulty signal at a different junction.  Please try reporting a new issue, like a problem at a different public toilet.  Please try reporting a new issue, like something that needs fixing in a different park.  Please try reporting a new issue, like a missing ramp in a different place.  Please try reporting a new issue.", "stream": true, "voice": "en-in-assistant-10"}' || left=1; sleep 40; }
  have dup-chars || { post dup-chars '{"text": "A.  B.  C.  D.  E.  F.  G.  H.  I.  J.  K.  L.  M.  N.  O.  P.  Q.  R.  S.  T.  U.  V.  W.  X.  Y.  Z.  0.  1.  2.  3.  4.  5.  6.  7.  8.  9.", "stream": true, "voice": "en-in-assistant-10"}' || left=1; sleep 40; }
  have d-lines || { post d-lines '{"text": "Careful, pothole ahead.  That was a small pothole. 500 rupees charged to the government.  Okay, drive mode is on. I\u0027ll watch out for potholes. Drive safe!  That was a moderate pothole. 2000 rupees charged to the government.  That was a big pothole. 5000 rupees charged to the government.", "stream": true, "voice": "en-in-assistant-10"}' || left=1; sleep 40; }
  have dup-noid || { post dup-noid '{"text": "This pothole has already been reported at this location.  This road damage has already been reported at this location.  This streetlight problem has already been reported at this location.  This garbage problem has already been reported at this location.  This drainage problem has already been reported at this location.  This water leak has already been reported at this location.  This sidewalk problem has already been reported at this location.  This traffic signal problem has already been reported at this location.  This public toilet problem has already been reported at this location.  This park problem has already been reported at this location.  This accessibility problem has already been reported at this location.  This issue has already been reported at this location.", "stream": true, "voice": "en-in-assistant-10"}' || left=1; sleep 40; }
  have fix-c || { post fix-c '{"text": "This garbage problem has already been reported with this reference number.  Duplicate report detected.  This traffic signal problem has already been reported at this location.  This park problem has already been reported at this location.  The reference number is N V R, 8 K 5 8 K.  Thank you.", "stream": true}' || left=1; sleep 25; }
  [ $left = 0 ] && break
done
[ $left = 0 ] && echo "All recorded. You can close this window." || echo "Not finished: run this file again later."
