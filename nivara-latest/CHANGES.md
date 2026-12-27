# NIVARA — latest version (deployed at https://nivara-xi.vercel.app)

This folder is the complete current site, as deployed on Vercel.

## Features
- **Civic reports** shared between devices (`api/reports.js`, `js/sync.js`),
  with photos, a city map, hotspots, and offline reports that are sent when the
  internet is back (`js/offline.js`, `sw.js`).
- **Duplicate detection** (`api/duplicate-check.js`): the same problem at the
  same place is caught, and the popup is read out.
- **Photo analysis** that fills in the report (`api/analyze-photo.js`) and
  **repair checks** from before/after photos (`api/verify-repair.js`).
- **AI city officer** (`api/city-officer.js`, `js/city-officer.js`): a daily
  repair plan in the authority console, with one officer's route at a time on
  Google Maps (`js/route-map.js`).
- **Drive mode** (`drive.html`, `js/drive.js`): pothole warnings while driving,
  from the phone camera and known reports.
- **City news** (`api/news.js`, `js/news.js`): Bengaluru weather, air quality
  and headlines from the newspapers' own feeds, refreshed every hour.
- **NIVARA Guide chatbot** (`js/chatbot.js`, `api/chat.js`) with spoken replies.
- **One natural voice** for the chatbot, the popups and Drive mode
  (`api/tts.js`, `js/voice-player.js`, recordings in `assets/voice`).
- The loading animation also plays for "Report an issue" (`js/page-loader.js`),
  the site always opens at the top of the home page, and the menu is in capitals
  on one line.
- Tests: `node --test tests/*.cjs`.

## Keys
API keys are **not** in this repository. They live in Vercel's encrypted
environment variables; see `.env.example` for the names. For Google Maps,
copy `js/config.local.example.js` to `js/config.local.js` and add your key.
