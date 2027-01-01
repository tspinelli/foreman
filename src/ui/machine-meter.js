const formatter = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 });

export function statusLabels({ agents = 0, tests = 0 } = {}, { running: jobs = 0, waiting = 0 } = {}) {
  const running = agents || tests || jobs;
  const kind = agents ? "agent" : tests ? "test" : "job";
  if (running) return {
    running,
    full: `${running} ${kind}${running === 1 ? "" : "s"} running${waiting ? ", " + waiting + " waiting" : ""}`,
    short: running + " running",
  };
  if (waiting) return { running, full: waiting + " waiting for the Mac", short: waiting + " waiting" };
  return { running, full: "Idle", short: "Idle" };
}

export function paintMachineMeter(reading, mac) {
  const link = document.getElementById("machine-meter");
  if (location.pathname === "/machine") link.setAttribute("aria-current", "page");
  else link.removeAttribute("aria-current");
  link.onclick = () => document.getElementById("status-pop").hidePopover();
  const { full, short, running } = statusLabels(mac, reading);
  const chip = document.getElementById("status-chip");
  chip.classList.toggle("running", running > 0);
  chip.setAttribute("aria-label", full);
  chip.firstElementChild.textContent = full;
  chip.querySelector(".short").textContent = short;
  document.getElementById("status-label").textContent = full;
  document.getElementById("status-cores").textContent = Number.isFinite(reading?.cores) && reading.capacity
    ? `${formatter.format(reading.cores)} of ${reading.capacity} cores in use` : "Cores: Measuring";
  document.getElementById("status-memory").textContent = Number.isFinite(reading?.memory)
    ? formatter.format(reading.memory / 1024 ** 3) + " GB memory in use" : "Memory: Measuring";
}
