const digits = new Intl.NumberFormat("en-US", { maximumSignificantDigits: 3 });
const counts = new Intl.NumberFormat("en-US", { notation: "compact", maximumSignificantDigits: 3 });
const money = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 0 });

export function short(value, kind = "count") {
  if (!Number.isFinite(value)) return "—";
  if (kind === "money") return Math.abs(value) >= 100 ? money.format(value)
    : (value < 0 ? "-$" : "$") + digits.format(Math.abs(value));
  if (kind === "percent") return digits.format(value * 100) + "%";
  if (kind === "time") {
    if (value > 0 && value < 1000) return "under 1 s";
    const [scale, unit] = value < 60000 ? [1000, "s"] : value < 3600000 ? [60000, "min"] : [3600000, "h"];
    return digits.format(value / scale) + " " + unit;
  }
  return counts.format(value);
}

export function figure(value, kind = "count") {
  if (!Number.isFinite(value)) return "—";
  const exact = kind === "time" ? value + " ms" : kind === "percent" ? value * 100 + "%"
    : kind === "money" ? value + " USD" : String(value);
  return `<span title="${exact}">${short(value, kind)}</span>`;
}

export function ago(at, now = Date.now()) {
  const minutes = Math.max(0, Math.floor((now - new Date(at).getTime()) / 60000));
  if (minutes < 1) return "just now";
  if (minutes < 60) return minutes + " min ago";
  if (minutes < 1440) return Math.floor(minutes / 60) + " h ago";
  const days = Math.floor(minutes / 1440);
  return days + (days === 1 ? " day ago" : " days ago");
}
