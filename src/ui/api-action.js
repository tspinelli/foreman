// The API boundary gives actions with no local pending state a consistent fallback.
let gesture;
export let activeRequests = 0;
const pending = new WeakMap();
const feedback = new WeakMap();
const controls = 'button, select, input, a[href], [role="button"]';

export function captureApiActions(root) {
  for (const type of ["click", "submit", "change", "drop"]) {
    root.addEventListener(type, event => {
      const control = event.submitter || event.target.closest?.(controls) || event.target.closest?.("label")?.control;
      const origin = { control };
      gesture = origin;
      setTimeout(() => { if (gesture === origin) gesture = null; }, 0);
    }, { capture: true });
  }
}

export const actionPending = control => pending.has(control);

export function actionMessage(control, message, failed = false) {
  if (!control?.isConnected) return;
  let line = feedback.get(control);
  if (!line?.isConnected) {
    line = control.ownerDocument.createElement("span");
    feedback.set(control, line);
    (control.closest("label") || control).after(line);
  }
  line.className = failed ? "inline-error" : "hint";
  line.setAttribute("role", failed ? "alert" : "status");
  line.textContent = message;
}

/**
 * @template T
 * @param {() => Promise<T>} request
 * @param {{ control?: any, busy?: string, repaint?: (data: T) => void | Promise<void>, key?: string, managed?: boolean, error?: HTMLElement | null }} [options]
 */
export async function runApiAction(request, {
  control = gesture?.control,
  busy,
  repaint,
  key,
  managed = false,
  error: errorLine,
} = {}) {
  if (!control?.isConnected) control = null;
  if (control && pending.has(control) && pending.get(control) === key) {
    const message = "This action is already running. Wait for it to finish.";
    actionMessage(control, message);
    throw new Error(message);
  }
  if (control && pending.has(control)) control = null;
  const ownsDisabled = control && control.isConnected && "disabled" in control && !control.disabled;
  const existingLabel = control?.disabled && control.tagName === "BUTTON" && /(?:…|\.\.\.)$/.test(control.textContent.trim());
  const ownsLabel = !managed && control && control.tagName === "BUTTON" && !control.children.length && (busy || !existingLabel);
  const progress = busy || "Working…";
  const label = ownsLabel ? control.textContent : null;
  if (errorLine) errorLine.textContent = "";
  if (control) {
    pending.set(control, key);
    if (control.tagName === "BUTTON") control.ariaBusy = "true";
    feedback.get(control)?.remove();
    if (ownsDisabled) control.disabled = true;
    if (ownsLabel) control.textContent = progress;
    else if (!managed && !existingLabel) actionMessage(control, progress);
  }
  activeRequests++;
  try {
    const data = await request();
    feedback.get(control)?.remove();
    await repaint?.(data);
    return data;
  } catch (error) {
    feedback.get(control)?.remove();
    const message = error.message || "That didn’t work. Try again.";
    if (errorLine?.isConnected) errorLine.textContent = message;
    else if (!managed) actionMessage(control, message, true);
    throw error;
  } finally {
    activeRequests--;
    if (control?.tagName === "BUTTON") control.ariaBusy = null;
    if (control) pending.delete(control);
    if (ownsDisabled) control.disabled = false;
    if (ownsLabel && control.textContent === progress) control.textContent = label;
  }
}
