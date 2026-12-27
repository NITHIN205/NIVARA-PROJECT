// Plays the home page's "Rendering the city" loader between pages. It reuses
// the #loader markup and the existing CSS (fade via .is-done); nothing about
// the animation itself is changed.
//   Home "Sign in"      → loader → login.html
//   "Report an issue"   → loader → sign-in (or report page), from any page
//   Successful sign-in  → loader → next page (called from js/login.js)

(function () {
  "use strict";

  const FADE_MS = 600; // matches .loader's opacity transition in css/style.css
  const SHOW_MS = 850; // same on-screen time as the first page load (js/main.js)
  const FLAG = "nivara.loaderArrival";

  let leaving = false;
  const loader = () => document.getElementById("loader");

  // Map, My reports, Drive mode, Report and the console have no loader of their
  // own: add the same markup, hidden, the first time it is needed.
  function ensureLoader() {
    if (loader()) return;
    const el = document.createElement("div");
    el.className = "loader is-done";
    el.id = "loader";
    el.style.zIndex = "500";
    el.setAttribute("role", "status");
    el.setAttribute("aria-live", "polite");
    el.innerHTML = '<div class="loader-mark"><strong>NIVARA</strong><div class="loader-bar" aria-hidden="true"><span></span></div><p>Rendering the city</p></div>';
    document.body.appendChild(el);
    void el.offsetWidth; // start hidden, so it fades in
  }

  // Fade the loader in over the current page, then open `url`.
  // `continues`: the next page shows the loader itself, so hand over right
  // after the fade; otherwise play it in full here first.
  function go(url, { continues = false } = {}) {
    const el = loader();
    if (!el) { location.href = url; return; }
    if (leaving) return;
    leaving = true;
    el.classList.remove("is-done");
    setTimeout(() => { location.href = url; }, continues ? FADE_MS : FADE_MS + SHOW_MS);
  }

  window.NivaraLoader = { go };

  // Arriving on the sign-in page from Home: keep the loader up, then fade out.
  if (document.body.dataset.page === "login") {
    let arrived = false;
    try {
      arrived = sessionStorage.getItem(FLAG) === "1";
      sessionStorage.removeItem(FLAG);
    } catch { /* storage blocked: open the page without the loader */ }
    const el = loader();
    if (arrived && el) {
      el.style.transition = "none"; // already covering: no fade-in
      el.classList.remove("is-done");
      void el.offsetWidth;
      el.style.transition = "";
      setTimeout(() => { if (!leaving) el.classList.add("is-done"); }, SHOW_MS);
    }
  }

  // The menu's "Sign in" (Home only) and every "Report an issue" link.
  const isHome = !document.body.dataset.page;
  const isSignIn = (a) => isHome && a.matches("a.nav-signin, [data-mobile-auth] a");
  const isReport = (a) => /\breport an issue\s*$/i.test(a.textContent) && /\/(login|report)(\.html)?$/.test(a.pathname);

  document.addEventListener("click", (e) => {
    const link = e.target.closest?.("a[href]");
    if (!link || !(isSignIn(link) || isReport(link))) return;
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    if (leaving) return;
    document.getElementById("nav")?.classList.remove("is-open");
    document.getElementById("navToggle")?.setAttribute("aria-expanded", "false");
    ensureLoader();
    // The sign-in page carries the loader on; the report page does not.
    const toLogin = /\/login(\.html)?$/.test(link.pathname);
    if (toLogin) try { sessionStorage.setItem(FLAG, "1"); } catch { /* ignore */ }
    go(link.href, { continues: toLogin });
  });

  // Browser Back can restore this page exactly as it was left (loader up).
  window.addEventListener("pageshow", (e) => {
    if (!e.persisted) return;
    leaving = false;
    loader()?.classList.add("is-done");
  });
})();
