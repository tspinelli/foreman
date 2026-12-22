import { runApiAction } from "./api-action.js";

export function settingsNav(sections, label) {
  return `<nav class="settings-nav" aria-label="${label}">${Object.entries(sections).map(([id, name]) =>
    `<button type="button" class="quiet" data-section="${id}" aria-controls="settings-${id}">${name}</button>`).join("")}</nav>`;
}

export function mountSettingsSections(root, address, navigation, sections, path, anchors = {}) {
  const show = section => {
    for (const item of Object.keys(sections)) {
      root.querySelector("#settings-" + item).hidden = section !== item;
      const button = root.querySelector(`[data-section="${item}"]`);
      if (section === item) button.setAttribute("aria-current", "page");
      else button.removeAttribute("aria-current");
    }
  };
  const section = new URLSearchParams(address.search).get("section");
  show(Object.hasOwn(sections, section) ? section : anchors[address.hash] || Object.keys(sections)[0]);
  root.querySelector(".settings-nav").onclick = e => {
    const next = e.target.closest("[data-section]")?.dataset.section;
    if (!Object.hasOwn(sections, next)) return;
    navigation.replaceState(navigation.state, "", path + "?section=" + next);
    show(next);
  };
}

export function settingRow(id, label, help, control) {
  return `<div class="setting-row"><div><label for="${id}">${label}</label></div><div class="setting-control">${control}<p class="hint" id="${id}-help">${help}</p></div></div>`;
}

// Existing project forms also serve Add project. Lay them out as rows only when editing settings.
export function layoutSettingRows(host) {
  for (const label of host.querySelectorAll("label[for], label:has(> input[type=checkbox]), label:has(> select)")) {
    if (label.closest(".setting-row, .pick")) continue;
    const control = label.control || label.querySelector("input, select");
    if (!control || control.closest(".swatches")) continue;
    const model = control.closest('[id^="mr-"][id$="-slot"]');
    const field = model || control.closest(".field-row") || control;
    const picker = label.nextElementSibling?.matches("[data-test-picker]") ? label.nextElementSibling : null;
    const help = (label.contains(control) ? label : field).nextElementSibling;
    const row = document.createElement("div"), copy = document.createElement("div"), slot = document.createElement("div");
    row.className = "setting-row";
    slot.className = "setting-control";
    label.before(row);
    if (!control.id) control.id = "setting-" + host.querySelectorAll(".setting-row").length + "-" + (host.id || "panel");
    label.htmlFor = control.id;
    copy.append(label);
    if (picker) slot.append(picker);
    slot.append(field);
    if (help?.matches(".hint")) {
      help.id ||= control.id + "-help";
      control.setAttribute("aria-describedby", help.id);
      slot.append(help);
    }
    row.append(copy, slot);
  }
}

export function confirmRegenerate(exists, ask) {
  return !exists || ask();
}

export async function confirmLoginOff(enabled, ask, write) {
  if (!enabled && !await ask()) throw new Error("Start at login is still on.");
  return write(enabled);
}

// Serialize writes from this page and offer Undo for the most recent successful edit in a panel.
export function settingSaves(status, undo) {
  let queue = Promise.resolve(), pending = 0, revert;
  const save = (write, restore, control) => {
    pending++;
    undo.disabled = true;
    status.className = "hint";
    status.textContent = "Saving…";
    queue = queue.then(async () => {
      try {
        revert = await runApiAction(write, { control, managed: true }) || revert;
        status.className = revert ? "hint saved" : "hint";
        status.textContent = revert ? "Saved" : "Restored";
      } catch (error) {
        restore?.();
        status.className = "hint";
        status.textContent = error.message + " Change the setting again to retry.";
      } finally {
        pending--;
        undo.hidden = !revert;
        undo.disabled = pending > 0;
      }
    });
    return queue;
  };
  undo.onclick = () => {
    if (pending || !revert) return;
    return save(async () => {
      await revert();
      revert = null;
    }, undefined, undo);
  };
  return save;
}

export const saveFeedback = `<div class="actions flush setting-feedback"><span class="hint" data-save-status role="status"></span><button type="button" class="quiet" data-undo-setting hidden>Undo</button></div>`;

export function panelSaves(panel) {
  return settingSaves(panel.querySelector("[data-save-status]"), panel.querySelector("[data-undo-setting]"));
}

export function bindSetting(input, save, write, read = input => input.type === "checkbox" ? input.checked : input.value) {
  let confirmed = read(input);
  const show = value => { if (input.type === "checkbox") input.checked = value; else input.value = value ?? ""; };
  input.onchange = () => {
    if (!input.reportValidity()) { show(confirmed); return; }
    const next = read(input);
    return save(async () => {
      const before = confirmed;
      await write(next);
      confirmed = next;
      return async () => {
        await write(before);
        confirmed = before;
        if (read(input) === next) { show(before); input.focus(); }
      };
    }, () => { if (read(input) === next) show(confirmed); }, input);
  };
}
