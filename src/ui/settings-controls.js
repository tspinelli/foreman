export function settingRow(id, label, help, control) {
  return `<div class="setting-row"><div><label for="${id}">${label}</label><p class="hint" id="${id}-help">${help}</p></div><div class="setting-control">${control}</div></div>`;
}

// Existing project forms also serve Add project. Lay them out as rows only when editing settings.
export function layoutSettingRows(host) {
  for (const label of host.querySelectorAll("label[for], label:has(> input[type=checkbox]), label:has(> select)")) {
    if (label.closest(".setting-row, .pick")) continue;
    const control = label.control || label.querySelector("input, select");
    if (!control || control.closest(".swatches")) continue;
    const field = control.closest('[id$="-slot"]') || control;
    if (field !== control && !field.id.startsWith("mr-")) continue;
    const help = (label.contains(control) ? label : field).nextElementSibling;
    const row = document.createElement("div"), copy = document.createElement("div"), slot = document.createElement("div");
    row.className = "setting-row";
    slot.className = "setting-control";
    label.before(row);
    if (!control.id) control.id = "setting-" + host.querySelectorAll(".setting-row").length + "-" + (host.id || "panel");
    label.htmlFor = control.id;
    copy.append(label);
    if (help?.matches(".hint")) {
      help.id ||= control.id + "-help";
      control.setAttribute("aria-describedby", help.id);
      copy.append(help);
    }
    slot.append(field);
    row.append(copy, slot);
  }
}

// Serialize writes from this page and offer Undo for the most recent successful edit in a panel.
export function settingSaves(status, undo) {
  let queue = Promise.resolve(), pending = 0, revert;
  const save = (write, restore) => {
    pending++;
    undo.disabled = true;
    status.textContent = "Saving…";
    queue = queue.then(async () => {
      try {
        revert = await write() || revert;
        status.textContent = revert ? "Saved" : "Restored";
      } catch (error) {
        restore?.();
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
    });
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
    }, () => { if (read(input) === next) show(confirmed); });
  };
}
