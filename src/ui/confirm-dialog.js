export function confirmAction({ message, action }, trigger = document.activeElement) {
  return new Promise(resolve => {
    const dialog = document.createElement("dialog");
    dialog.className = "folder-dialog confirm-dialog";
    dialog.setAttribute("aria-label", action);
    dialog.setAttribute("aria-describedby", "confirm-description");
    dialog.innerHTML = '<p class="prose" id="confirm-description"></p><div class="actions"><button type="button" class="quiet" autofocus>Not now</button><button type="button" class="quiet danger"></button></div>';
    dialog.querySelector("p").textContent = message;
    const [dismiss, proceed] = dialog.querySelectorAll("button");
    proceed.textContent = action;
    dismiss.onclick = () => dialog.close();
    proceed.onclick = () => dialog.close("confirmed");
    dialog.oncancel = event => {
      event.preventDefault();
      dialog.close();
    };
    dialog.onkeydown = event => {
      if (event.key !== "Tab") return;
      event.preventDefault();
      (document.activeElement === dismiss ? proceed : dismiss).focus();
    };
    dialog.onclose = () => {
      dialog.remove();
      if (trigger?.isConnected) trigger.focus();
      resolve(dialog.returnValue === "confirmed");
    };
    document.body.append(dialog);
    dialog.showModal();
  });
}
