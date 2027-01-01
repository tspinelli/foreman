import { checkTime, duration, stageRemaining } from "./stage-rail.js";

// Navigation can overlap a slow load. Only the latest page can end its quiet window.
let generation = 0, muted = true, installed = false;
export function quiet() {
  const page = ++generation;
  muted = true;
  if (installed) document.documentElement.setAttribute("data-motion-quiet", "");
  return () => {
    if (installed) requestAnimationFrame(() => requestAnimationFrame(() => {
      if (page !== generation) return;
      muted = false;
      document.documentElement.removeAttribute("data-motion-quiet");
    }));
  };
}

export function still() {
  return muted || document.hidden || matchMedia("(prefers-reduced-motion: reduce)").matches;
}

export function cueFor({ kind, before, after, periodChanged = false }, { quiet, reduced }) {
  if (quiet || before === after) return "";
  if (kind === "turn" && after) return "just-turned";
  if (reduced) return "";
  switch (kind) {
    case "check": return before === "running" && after === "passed" ? "just-passed" : "";
    case "land": return before && after === "Done" ? "just-landed" : "";
    case "count": case "state": return "roll";
    case "tile": return periodChanged ? "roll" : "";
    case "trend": case "bar": return "grow";
    case "needs": case "activity": case "saved": return after ? "just-in" : "";
    default: return "";
  }
}

export function tickText(ms) {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  const minutes = Math.floor(seconds / 60);
  return (minutes >= 60 ? Math.floor(minutes / 60) + " h " : "") +
    (minutes ? minutes % 60 + " min " : "") + seconds % 60 + " s";
}

export function splitNumber(text) {
  const parts = /^(-?\$?)(\d[\d,]*(?:\.\d+)?)(%|[KMBT]| (?:s|min|h))?$/.exec(text);
  if (!parts) return null;
  return { prefix: parts[1], value: Number(parts[2].replaceAll(",", "")), suffix: parts[3] || "",
    decimals: parts[2].split(".")[1]?.length || 0 };
}

// Leave the final accessible figure in place while its visual copy counts up.
function countUp(el, number, preference) {
  cancelAnimationFrame(el.countFrame);
  const token = getComputedStyle(el).getPropertyValue("--dur-3").trim();
  const duration = parseFloat(token) * (token.endsWith("ms") ? 1 : 1000);
  const start = performance.now(), final = el.textContent, page = generation;
  const format = new Intl.NumberFormat("en-US", { minimumFractionDigits: number.decimals, maximumFractionDigits: number.decimals });
  function draw(now) {
    if (!el.isConnected || preference.matches || document.hidden || page !== generation || el.textContent !== final || now >= start + duration) {
      delete el.dataset.counting;
      return;
    }
    el.dataset.counting = number.prefix + format.format(number.value * (now - start) / duration) + number.suffix;
    el.countFrame = requestAnimationFrame(draw);
  }
  if (duration > 0) draw(start);
}

const samples = new WeakMap();
export function tick(el, now) {
  const value = Number(el.dataset.tick);
  let sample = samples.get(el);
  if (!sample || sample.value !== value) samples.set(el, sample = { value, at: now });
  const elapsed = value + now - sample.at;
  const text = el.lastChild;
  if (text?.nodeType !== 3) return;
  const expected = Number(el.dataset.tickOf);
  if (el.dataset.tickBoard !== undefined) {
    const left = value - (now - sample.at);
    const label = el.dataset.tickBoard + (left <= 0 ? "" : left < 60000 ? ", less than a minute left" : `, about ${duration(left)} left`);
    if (text.data !== label) text.data = label;
    return;
  }
  if (el.dataset.tickCheck !== undefined) {
    const left = Number(el.dataset.tickLeft) - (now - sample.at);
    const label = checkTime({ status: "running", duration_ms: elapsed, expected_ms: expected || undefined,
      remaining_ms: left > 0 ? left : undefined });
    if (text.data !== label) text.data = label;
    return;
  }
  const remaining = el.previousElementSibling?.querySelector("[data-stage-remaining]");
  if (remaining) {
    const label = stageRemaining(expected, elapsed);
    if (remaining.textContent !== label) remaining.textContent = label;
  }
  const suffix = expected > 0 ? " working. Typical working time: " + (expected < 60000 ? "under a minute" : duration(expected)) + "." : el.hasAttribute("data-tick-of") ? " working so far" : " elapsed";
  const label = " " + tickText(elapsed) + suffix;
  if (text.data !== label) text.data = label;
  const bar = el.querySelector(".stage-bar > span");
  if (bar) {
    const percent = Number(Math.min(100, Math.floor(elapsed / 1000) * 1000 / expected * 100).toFixed(2));
    if (parseFloat(bar.style.width) !== percent) bar.style.width = percent + "%";
  }
}

export function installMotion({ view, nav }) {
  if (typeof MutationObserver !== "function" || typeof matchMedia !== "function") return;
  installed = true;
  const preference = matchMedia("(prefers-reduced-motion: reduce)");
  const chip = document.getElementById("status-chip");
  let previous = new Map(), tickers = [], timer;
  // Anchor positions resolve during layout. Give the transition numeric endpoints.
  function alignThumbs() {
    for (const button of view.querySelectorAll('.usage-choices [aria-pressed=true], .graph-mode [aria-pressed=true]')) {
      const group = button.parentElement;
      if (button.offsetParent !== group) continue;
      group.style.setProperty("--thumb-left", button.offsetLeft + "px");
      group.style.setProperty("--thumb-width", button.offsetWidth + "px");
    }
  }
  window.addEventListener("resize", alignThumbs);
  const clocks = () => { if (!document.hidden) tickers.forEach(el => tick(el, Date.now())); };
  function refresh() {
    // Compare logical values: morph can replace a keyed pill, or move an unchanged row.
    const next = new Map();
    const remember = (key, value) => { next.set(key, value); return previous.get(key); };
    const show = (el, kind, before, after, periodChanged = false) => {
      if (!el) return;
      const cue = cueFor({ kind, before, after, periodChanged }, { quiet: muted || document.hidden, reduced: preference.matches });
      if (!cue || !el.getClientRects().length) return;
      const number = kind === "tile" && splitNumber(after);
      if (number) return countUp(el, number, preference);
      el.motionCue = cue;
      el.classList.add(cue);
      if (cue === "just-turned") setTimeout(() => clearCue(el, cue), 2000);
    };

    const count = nav.querySelector(".count"), n = count?.textContent || "0";
    show(count, "count", remember("count", n), n);
    for (const el of chip.children) {
      const waiting = el.textContent.match(/(\d+) waiting\b/)?.[1] || "0";
      show(el, "count", remember(el, waiting), waiting);
    }
    const needs = view.querySelector('[data-key="needs-you"]');
    if (needs) {
      for (const el of view.querySelectorAll(".board-row [data-step]")) {
        const step = el.dataset.step, old = remember("step:" + el.closest("li").dataset.key, step);
        if (old) show(el, "state", old, step);
      }
      const ready = remember("board", true);
      for (const row of needs.querySelectorAll(".board-rows > li[data-key]")) {
        const old = remember("needs:" + row.dataset.key, true);
        if (ready) show(row, "needs", old, true);
      }
    }

    const pill = view.querySelector(".task-meta .state");
    if (pill) {
      const state = pill.textContent, old = remember("state", state);
      if (old) show(pill, "state", old, state);
      const ship = view.querySelector("#task-stage-ship");
      const landing = ship?.dataset.stageState === "done" ? state : ship?.dataset.stageState;
      show(ship?.parentElement, "land", remember("landing", landing), landing);
      const area = view.querySelector(".action-area[data-turn]");
      if (remember("turn", !!area) === false) show(area, "turn", false, true);
      for (const el of view.querySelectorAll(".stage-check-status")) {
        const key = el.closest("section[id]")?.id + ":" + el.closest("li").dataset.key;
        show(el, "check", remember(key, el.dataset.checkStatus), el.dataset.checkStatus);
      }
    }
    for (const group of view.querySelectorAll(".task-brief, #task-rest ol.log")) {
      const section = group.matches(".task-brief") ? "latest" : "history";
      const seen = remember(section, true);
      for (const time of group.querySelectorAll("ol.log > li > time[datetime]")) {
        const key = section + ":" + time.dateTime;
        const old = remember(key, true);
        if (seen) show(time.parentElement, "activity", old, true);
      }
    }

    const figures = view.querySelector(".usage-figures");
    if (figures) {
      const period = figures.dataset.period, last = remember("period", period);
      figures.querySelectorAll(".card").forEach(card => {
        const key = card.querySelector("dt").textContent;
        const value = card.querySelector("dd"), path = card.querySelector("path"), d = path?.getAttribute("d");
        const old = remember(key, value.textContent), trend = remember(key + ":trend", d);
        if (last !== undefined) {
          show(value, "tile", old, value.textContent, period !== last);
          show(path, "trend", trend, d);
        }
      });
      for (const bar of view.querySelectorAll(".usage-day-bars li > span, #usage-results .ins-track > span")) {
        const size = bar.getAttribute("style"), old = remember(bar, size);
        if (last !== undefined && (old === undefined || period !== last)) show(bar, "bar", old, size);
      }
    }
    for (const el of view.querySelectorAll(".setting-feedback [data-save-status]")) {
      const saved = el.classList.contains("saved");
      if (remember(el, saved) === false) show(el, "saved", false, saved);
    }
    alignThumbs();
    previous = next;
    tickers = [...view.querySelectorAll("[data-tick]")];
    clocks();
    if (tickers.length && !timer) timer = setInterval(clocks, 1000);
    if (!tickers.length && timer) { clearInterval(timer); timer = undefined; }
  }

  function clearCue(el, cue) {
    if (el.motionCue !== cue) return;
    delete el.motionCue;
    el.classList.remove(cue);
  }
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden && !muted) quiet()();
  });
  const observer = new MutationObserver(records => {
    if (records.every(r => r.type === "characterData" && r.target.parentElement?.hasAttribute("data-tick"))) clocks();
    else refresh();
  });
  const options = { subtree: true, childList: true, characterData: true, attributes: true,
    attributeFilter: ["data-turn", "data-check-status", "datetime", "d", "data-period", "data-tick", "data-step", "class", "aria-pressed"] };
  for (const root of [view, nav, chip]) {
    observer.observe(root, options);
    const finished = event => {
      const el = event.target;
      if (event.animationName === "land-fill") {
        if (el === el.parentElement.lastElementChild) clearCue(el.parentElement, "just-landed");
      } else if (["cue-in", "check-tick", "owner-wash", "bar-grow", "line-draw", "count-roll"].includes(event.animationName)) {
        if (el.motionCue && el.motionCue !== "just-turned") clearCue(el, el.motionCue);
      }
    };
    root.addEventListener("animationend", finished);
    root.addEventListener("animationcancel", finished);
  }
}
