// Signs people out when they close NIVARA, for safety on shared computers.
//
// Loaded first in the <head> of every page, so nothing is drawn for somebody
// who has already left. Only the sign-in is removed: accounts, reports,
// settings and everything else stay in this browser.
//
// "Closed" means that no tab shows NIVARA any more. A tab knows itself by
// sessionStorage, so moving between pages and reloading never signs out. A new
// tab stays signed in only while another NIVARA tab is open. Every open page
// also holds a browser lock, which ends with the page even when a phone or a
// crash closes it without telling us.

(function () {
  "use strict";

  const SIGN_IN = ["nivara.session", "nivara.officerToken"];
  const HALF_DONE = ["nivara.pendingAuthority", "nivara.otpUser"];
  const TABS = "nivara.openTabs"; // { tab: when it was opened }
  const TAB = "nivara.tab", LEFT = "nivara.tabLeft"; // this tab: its name, when its last page was left
  const LOCK = "nivara-open";
  const AWAY_MS = 60000; // longer than any page takes to open: the tab was closed and brought back

  let here, saved;
  try { here = window.sessionStorage; saved = window.localStorage; here.getItem(TAB); saved.getItem(TABS); } catch { return; } // storage blocked: nobody can be signed in

  const tabs = () => { try { return JSON.parse(saved.getItem(TABS)) || {}; } catch { return {}; } };
  const write = (list) => { try { saved.setItem(TABS, JSON.stringify(list)); } catch { /* full: the lock still works */ } };
  const signedIn = () => SIGN_IN.some((k) => saved.getItem(k) !== null);

  function signOut() {
    SIGN_IN.forEach((k) => saved.removeItem(k));
    HALF_DONE.forEach((k) => here.removeItem(k));
  }

  let name = here.getItem(TAB);
  const left = Number(here.getItem(LEFT) || 0);
  const stayed = Boolean(name) && !(left && Date.now() - left > AWAY_MS);

  function arrive() {
    here.removeItem(LEFT);
    write({ ...tabs(), [name]: Date.now() });
  }
  function leave() {
    here.setItem(LEFT, String(Date.now()));
    const list = tabs();
    delete list[name];
    write(list);
  }

  // Held for as long as this page exists.
  function hold() {
    if (navigator.locks) navigator.locks.request(LOCK, { mode: "shared" }, () => new Promise(() => {})).catch(() => {});
  }

  let asked = null;
  if (!stayed) {
    const list = tabs();
    if (name) delete list[name];
    name = Math.random().toString(36).slice(2, 10);
    try { here.setItem(TAB, name); } catch { /* full */ }
    if (!Object.keys(list).length) { signOut(); write({}); }
    else if (signedIn() && navigator.locks) {
      // Another tab said it was open. Make sure it still is, before this page
      // takes the lock itself.
      asked = navigator.locks.query().then(({ held }) => {
        if (held.some((l) => l.name === LOCK) || !signedIn()) return;
        signOut();
        write({ [name]: Date.now() });
        window.location.reload();
      }).catch(() => {});
    }
  }
  arrive();
  if (asked) asked.then(hold); else hold();

  window.addEventListener("pagehide", leave);
  window.addEventListener("pageshow", (e) => {
    if (!e.persisted) return; // brought back with the Back button
    const gone = Number(here.getItem(LEFT) || 0);
    const alone = !Object.keys(tabs()).length;
    arrive();
    if (gone && Date.now() - gone > AWAY_MS && alone && signedIn()) { signOut(); window.location.reload(); }
  });
})();
