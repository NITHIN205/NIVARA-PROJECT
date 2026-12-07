# NIVARA

**Reimagining Tomorrow. Sustaining Today.**

A dynamic single-page website for **UN Sustainable Development Goal 11: Sustainable Cities and Communities**. NIVARA presents an urban-innovation platform with an animated graphics background, a challenge explorer, a live-city demonstration dashboard, a civic reporting demo, and an illustrative sustainability calculator.

Demonstration metrics, maps, and reports are simulated. Nothing is connected to municipal sensors or government services.

## Highlights

- **Animated graphics background** — a fixed canvas rendering drifting gradient orbs, a twinkling star field, a glowing city skyline, and a connected particle constellation. Falls back to a static frame when `prefers-reduced-motion` is set.
- **Scroll-driven motion** — reveal-on-scroll sections, staggered card entrances, count-up statistics, a scroll progress bar, and an animated loader.
- **Interactive sections** — filterable urban challenges with detail modals, an SDG-aligned live-city dashboard with canvas charts and a district map, a sustainability calculator, and a browser-local civic reporting demo.
- **Accessible & responsive** — keyboard-friendly modal, skip link, ARIA labelling, visible focus, and breakpoints for tablet and mobile.
- **Live city map** — the issue map and report location picker are real, interactive Google Maps (official Maps JavaScript API, default `roadmap`), so they show Google's standard roads, labels, parks and water.

## Stack

- HTML5, CSS3, native ES modules
- Canvas 2D for the background and dashboard charts
- `localStorage` for the reporting demo

No build step, no framework, no external JS dependencies. Fonts load from Google Fonts.

## Run locally

```bash
cd ~/nivara
python3 -m http.server 8765
```

Then open <http://localhost:8765>. ES modules do not load from a `file://` URL, so use a local server (or double-click `serve.command`). Opening the `.html` files directly will show a blank/broken page — always use the `http://localhost:8765/...` address.

## Project layout

```
nivara/
  index.html
  css/
    style.css        design system + layout
    animations.css   keyframes + scroll reveals
    responsive.css   breakpoints
  js/
    main.js               boot, nav, challenges, reveals, counters, reporting, calculator
    background.js         animated canvas background
    city-simulation.js    live-city dashboard + charts + district map
    maps.js               Google Maps JavaScript API loader (key from config)
  assets/icons/           logo and favicon
  serve.command
```

## Notes

- **Maps** are rendered by the official Google Maps JavaScript API (`mapTypeId: "roadmap"`, Google's default styling, no custom theme). The browser key lives in `js/config.js` (or the git-ignored `js/config.local.js`) and its Cloud project needs the Maps JavaScript API enabled with Billing on. Address search and autocomplete additionally need the Geocoding and Places APIs; without them the map still renders and addresses are typed as text.
- **Live City Intelligence** uses labelled demonstration data. Filters change the model; they do not read real AQI or energy meters.
- **Civic reporting** stores records in the browser only. Status values such as "Submitted" are local simulation.
- **Calculator** results are order-of-magnitude estimates with assumptions printed on the page.
- SDG framing follows published UN Goal 11 targets (11.1, 11.2, 11.3, 11.5, 11.6, 11.7, 11.b).
