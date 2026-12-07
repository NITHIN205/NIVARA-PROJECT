# NIVARA — latest version (deployed at https://nivara-xi.vercel.app)

This folder is the complete current site, as deployed on Vercel.

## Integrated features
- **NIVARA Guide chatbot** (`js/chatbot.js`, `api/chat.js`, `api/_lib/`) —
  website-wide AI assistant; works with free providers (Groq, Gemini) or
  OpenAI/Anthropic, and can answer from this GitHub repository.
- **Spoken chatbot replies** (`js/chatbot-voice.js`, `api/tts.js`) — natural
  Indian-English voice via Sarvam AI "Bulbul" (OpenAI backup, browser voice
  fallback), with a speaker on/off button and a spoken welcome.
- **Duplicate report detection** (`api/duplicate-check.js`,
  `js/api/duplicate-api.js`, `js/api/duplicate-local.js`) — same photo at the
  same location is blocked; local browser check plus cross-device Redis check.
- **Spoken duplicate notice** (`js/report.js`, `report.html`) — when a
  duplicate is found the popup says "This issue has already been reported.
  Its reference number is … Please try reporting a new issue." in the same
  Sarvam voice as the chatbot. The two fixed sentences are pre-loaded so the
  voice starts instantly.
- **Logo replays the loader** (`js/logo-replay.js`, one line in `index.html`)
  — clicking the NIVARA logo on the home page shows the "Rendering the city"
  loading screen again, then returns to the top of the home screen.
- Helper scripts: `deploy.command` (deploy to Vercel), `serve.command` (local
  preview), `add-sarvam-key.command` (save the Sarvam key in Vercel).

## Keys
API keys are **not** in this repository. They live in Vercel's encrypted
environment variables; see `.env.example` for the names. For Google Maps,
copy `js/config.local.example.js` to `js/config.local.js` and add your key.
