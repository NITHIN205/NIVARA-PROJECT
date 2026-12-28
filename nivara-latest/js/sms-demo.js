// Updates section on the home page: NIVARA's updates arriving as text messages
// on a phone. The messages are written in index.html. A demonstration only:
// nothing is sent. It plays by itself, over and over, while it is on the screen.

const EVERY_MS = 2300, HOLD_MS = 5200, FADE_MS = 700;

/** The phone's wallpaper: the website's own buildings (js/background.js), the
 *  same shapes, sizes, colours and fading windows, with a soft glow on the
 *  lights. Returns draw(milliseconds). */
function phoneCity(canvas) {
  const w = canvas.clientWidth, h = canvas.clientHeight, dpr = Math.min(devicePixelRatio || 1, 2);
  let seed = 23; // the same city every time
  const rnd = (a = 0, b = 1) => { seed = (seed * 16807) % 2147483647; return a + (seed / 2147483647) * (b - a); };
  // x, width, height, and whether its lights are on
  const buildings = [[-16, 66, 176, true], [56, 40, 118, false], [102, 72, 252, true], [180, 38, 150, false], [224, 80, 204, true]]
    .map(([x, bw, bh, lit]) => {
      const b = { x: (x / 296) * w, w: (bw / 296) * w, h: bh, lit, win: [] };
      if (lit) for (let wx = b.x + 8; wx < b.x + b.w - 8; wx += 12) for (let wy = h - bh + 12; wy < h - 8; wy += 14) if (rnd() > 0.42) b.win.push([wx, wy, rnd(0, 6.28)]);
      return b;
    });
  const stars = Array.from({ length: 44 }, () => [rnd(0, w), rnd(0, h * 0.6), rnd(0.4, 1.1), rnd(0, 6.28)]);

  const light = document.createElement("canvas"); // one soft light, stamped behind every window
  light.width = light.height = 60;
  const lc = light.getContext("2d"), lg = lc.createRadialGradient(30, 30, 0, 30, 30, 30);
  lg.addColorStop(0, "rgba(0,229,255,.5)"); lg.addColorStop(0.4, "rgba(0,229,255,.15)"); lg.addColorStop(1, "rgba(0,229,255,0)");
  lc.fillStyle = lg; lc.fillRect(0, 0, 60, 60);

  const ctx = canvas.getContext("2d");
  canvas.width = w * dpr; canvas.height = h * dpr;
  ctx.scale(dpr, dpr);
  return (ms) => {
    const t = ms / 1000, bg = ctx.createLinearGradient(0, 0, 0, h);
    bg.addColorStop(0, "#050b14"); bg.addColorStop(1, "#03121b");
    ctx.fillStyle = bg; ctx.fillRect(0, 0, w, h);
    for (const [x, y, r, c, a] of [[0.1, 0.3, 0.5, "0,229,255", 0.16], [0.95, 0.5, 0.45, "0,255,198", 0.13], [0.5, 0.92, 0.5, "0,229,255", 0.3]]) {
      const g = ctx.createRadialGradient(x * w, y * h, 0, x * w, y * h, r * h);
      g.addColorStop(0, `rgba(${c},${a})`); g.addColorStop(0.6, `rgba(${c},${a * 0.35})`); g.addColorStop(1, `rgba(${c},0)`);
      ctx.fillStyle = g; ctx.fillRect(0, 0, w, h);
    }
    for (const [x, y, r, ph] of stars) { ctx.fillStyle = `rgba(230,245,255,${0.2 + Math.abs(Math.sin(t * 0.6 + ph)) * 0.6})`; ctx.beginPath(); ctx.arc(x, y, r, 0, 6.28); ctx.fill(); }
    ctx.lineWidth = 1;
    for (const b of buildings) {
      ctx.fillStyle = b.lit ? "#060d13" : "#09161f"; ctx.fillRect(b.x, h - b.h, b.w, b.h);
      ctx.strokeStyle = `rgba(0,229,255,${b.lit ? 0.3 : 0.14})`; ctx.strokeRect(b.x + 0.5, h - b.h + 0.5, b.w, b.h + 2);
      for (const [x, y, ph] of b.win) {
        ctx.globalAlpha = 0.3 + Math.abs(Math.sin(t * 0.55 + ph)) * 0.7;
        ctx.drawImage(light, x - 11, y - 10.5, 26, 26);
        ctx.fillStyle = "#19e8ff"; ctx.fillRect(x, y, 4, 5);
      }
      ctx.globalAlpha = 1;
    }
  };
}

/** Today in Bengaluru, as a lock screen writes it: "Monday, 28 December". */
function today(now = new Date()) {
  const part = (options) => new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Kolkata", ...options }).format(now);
  return `${part({ weekday: "long" })}, ${part({ day: "numeric" })} ${part({ month: "long" })}`;
}

function play() {
  const section = document.getElementById("updates");
  if (!section) return;
  const steps = [...section.querySelectorAll(".sms-steps li")], cards = [...section.querySelectorAll(".sms-cards li")];
  const clock = section.querySelector(".sms-clock"), phone = section.querySelector(".sms-phone");
  const date = section.querySelector(".sms-date");
  const times = cards.map((card) => card.querySelector("time").textContent);
  const still = matchMedia("(prefers-reduced-motion: reduce)");

  /** Shows the first `n` messages; the newest is on top, as on a real phone. */
  function show(n) {
    date.textContent = today(); // checked with every message, so it also changes at midnight
    cards.forEach((card, i) => {
      card.classList.toggle("is-on", i < n);
      card.style.setProperty("--place", Math.max(0, n - 1 - i));
    });
    steps.forEach((step, i) => {
      step.classList.toggle("is-done", i < n);
      step.classList.toggle("is-now", i === n - 1);
    });
    if (n) clock.textContent = times[n - 1];
  }

  let timer = 0, n = 0, playing = false;
  function next() {
    if (n < cards.length) {
      show(n += 1);
      timer = setTimeout(next, n < cards.length ? EVERY_MS : HOLD_MS);
    } else {
      show(n = 0);
      timer = setTimeout(next, FADE_MS + 500);
    }
  }
  const canvas = section.querySelector(".sms-wall");
  let city = null, frame = 0;
  const paint = (ms) => { city(ms); frame = requestAnimationFrame(paint); };
  const stop = () => { clearTimeout(timer); cancelAnimationFrame(frame); playing = false; };
  const start = () => {
    playing = true;
    city ||= phoneCity(canvas);
    frame = requestAnimationFrame(paint);
    timer = setTimeout(next, 450);
  };

  if (still.matches) { show(cards.length); addEventListener("load", () => phoneCity(canvas)(0)); if (document.readyState === "complete") phoneCity(canvas)(0); return; }
  show(0);
  new IntersectionObserver(([e]) => {
    if (e.isIntersecting && !playing) start();
    else if (!e.isIntersecting && playing) stop();
  }, { threshold: 0.2 }).observe(phone);
}
play();
