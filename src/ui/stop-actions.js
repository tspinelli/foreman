export function retryNote(task) {
  if ((task.feature_work?.action ?? task.feature_work) === "sync") {
    return "Runs the merge and the full checks again. If they pass, Foreman lands the update by itself. There is nothing to accept.";
  }
}

export function stopActions(t, buildBox) {
  if (t.secrets?.found?.length && t.needs_you_reason?.startsWith("Secrets found before landing:")) {
    const findings = t.secrets.found.map(({ file, line, rule }) => `${file} line ${line} (${rule})`).join("\n");
    const sendBack = {
      key: "retry", action: "retry", label: "Send back to remove it", busy: "Sending back…", primary: true,
      answer: "Remove the flagged values from the task's files. Read them from configuration or delete them. Never print or copy them.\n\n" + findings,
      hint: "An agent removes the flagged values, the checks run again, and the task comes back for you to accept.",
    };
    const scanAgain = {
      key: "retry", action: "retry", label: "Scan again", busy: "Scanning…", primary: true,
      hint: "Remove the flagged values from the feature branch's commits before scanning again.",
    };
    return [
      t.feature_work ? scanAgain : sendBack,
      { key: "accept-anyway", action: "accept-anyway", label: "Not a secret: allow this once", busy: "Allowing…",
        effect: "Allows these findings for this task only. Later tasks are still scanned.", ...buildBox(t) },
      { key: "cancel", action: "cancel", label: "Cancel and clean up", busy: "Cancelling…", quiet: true },
    ];
  }
  if (t.proposal_id && /changed since this proposal/.test(t.needs_you_reason || "")) return [
    { key: "refresh-proposals", action: "retry", label: "Apply the proposals that still fit and refresh the others", busy: "Checking approved changes…", primary: true },
    { key: "cancel", action: "cancel", label: "Cancel and clean up", busy: "Cancelling…", quiet: true },
  ];
}

export function stopAdvice(task) {
  return task.state === "stuck" || task.state === "decision" && !task.decision?.choices?.length ? task.stop_advice || "" : "";
}

export function displayStopReason(reason, advice = "") {
  const detail = reason?.replace(/ Recommended: choose [^.]* if you want to continue, or cancel the task\./g, "");
  if (!advice) return detail;
  return detail?.replace(/ (?:Choose Try again (?:later, or cancel the task|when the Mac is quieter|to check the task again, or cancel the task|to renew the allowance, or cancel the task)|Check (?:your connection|this Mac's internet connection), then choose (?:Try again|Push again))\.$/, "");
}
