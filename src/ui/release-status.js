export function runningStatus(data) {
  if (data?.state?.running) return "release-status";
  if (data?.feature_state?.running) return "feature-release-status";
  if (data?.android_state?.running) return "android-release-status";
  return "";
}

export function showStatus(id) {
  const heading = id && document.getElementById(id);
  if (!heading) return;
  history.replaceState(history.state, "", "#" + id);
  heading.focus({ preventScroll: true });
  heading.scrollIntoView({ behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth", block: "start" });
}
