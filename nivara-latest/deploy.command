#!/bin/bash
# Deploy NIVARA to Vercel (production). Double-click to run.
cd "$(dirname "$0")" || exit 1
export PATH="/opt/homebrew/bin:/usr/local/bin:$HOME/.npm-global/bin:$PATH"
echo "Deploying NIVARA to Vercel (production)…"
if command -v vercel >/dev/null 2>&1; then
  vercel --prod --yes
else
  npx --yes vercel@latest --prod --yes
fi
status=$?
echo
if [ $status -eq 0 ]; then echo "✅ Deployed. Open https://nivara-xi.vercel.app"; else echo "❌ Deploy failed (exit $status). See messages above."; fi
echo "You can close this window."
