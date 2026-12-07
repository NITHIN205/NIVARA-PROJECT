// Single source of truth for browser-side settings.
//
// Maps are rendered with the official Google Maps JavaScript API (roadmap,
// Google's default map type and standard visual style). Set the browser key
// below, or in the git-ignored js/config.local.js (loaded after this file,
// which may override any value here — see js/config.local.example.js).
//
// Loaded by map.html and report.html before their page module.
window.NIVARA_CONFIG = {
  googleMapsApiKey: "AIzaSyBZ60Xjn8M7auWamXbTyj9ekcsUOE3A7HY",
  // Optional: a map ID from your own Google Cloud project. Google's public
  // sample ID is used when this is empty; a mapId is required for advanced
  // markers to render.
  googleMapsMapId: "",
  // Endpoint of the duplicate-report-detection serverless function
  // (api/duplicate-check.js, backed by Upstash Redis). Same-origin by
  // default so it works on any static host or Vercel deployment.
  duplicateCheckApiUrl: "/api/duplicate-check",
};
