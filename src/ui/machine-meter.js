import { esc } from "./view-helpers.js";

const formatter = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 });

export function paintMachineMeter(reading) {
  const link = document.getElementById("machine-meter");
  if (!link) return;
  if (location.pathname === "/machine") link.setAttribute("aria-current", "page");
  else link.removeAttribute("aria-current");
  if (!reading) return;
  const { cores: used, capacity, running, waiting } = reading;
  const idleWait = waiting > 0 && !running;
  const jobs = count => count + (count === 1 ? " job" : " jobs");
  const usedLabel = Number.isFinite(used) ? formatter.format(used) : "Measuring";
  const label = idleWait ? jobs(waiting) + " waiting, nothing running"
    : capacity ? `${usedLabel} of ${capacity} cores, ${jobs(running)}`
      : `Machine readings unavailable, ${jobs(running)}`;
  link.classList.toggle("machine-meter-wait", idleWait);
  link.innerHTML = `${capacity ? `<meter min="0" max="${capacity}" value="${used}" aria-label="Mac cores in use" aria-hidden="true"></meter>` : ""}<span>${esc(label)}</span>`;
}
