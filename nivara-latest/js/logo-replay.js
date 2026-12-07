// NIVARA logo → replay the "Rendering the city" loader, then show the top of
// the home page. Add-on for index.html only; it reuses the existing #loader
// element and its CSS (fade via .is-done) and changes nothing else.
// Ctrl/Cmd/Shift/middle clicks keep the browser's normal behaviour.

(function () {
  "use strict";

  const FADE_MS = 600; // matches .loader's opacity transition in css/style.css
  const SHOW_MS = 850; // same on-screen time as the first page load (js/main.js)

  let busy = false;

  function replay(e) {
    const loader = document.getElementById("loader");
    if (!loader) return; // no loader: let the link work as before
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    if (busy) return;
    busy = true;

    // close the mobile menu if it is open
    document.getElementById("nav")?.classList.remove("is-open");
    document.getElementById("navToggle")?.setAttribute("aria-expanded", "false");

    loader.classList.remove("is-done"); // fade the loader back in

    setTimeout(() => {
      // hidden behind the loader: jump straight to the top of the home screen
      window.scrollTo({ top: 0, left: 0, behavior: "instant" });
      if (location.hash && location.hash !== "#home") {
        history.replaceState(null, "", location.pathname + location.search + "#home");
      }

      setTimeout(() => {
        loader.classList.add("is-done"); // fade out, revealing the home screen
        setTimeout(() => (busy = false), FADE_MS);
      }, SHOW_MS);
    }, FADE_MS);
  }

  function init() {
    document.querySelectorAll("#nav .logo").forEach((a) => a.addEventListener("click", replay));
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
  else init();
})();
