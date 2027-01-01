import { current, patch } from "./app.js";
import { api, esc, md } from "./view-helpers.js";
import { releaseStepper } from "./release-stepper.js";

const notesLimit = 500;
const edits = new Map();

export function mountAndroidRelease(host, page) {
  const p = page.p;
  let setup, checking = false, acting = false, error = "";
  let inherited = "", wasRunning = false;

  async function check(event) {
    const control = event?.currentTarget ?? null;
    checking = true;
    error = "";
    paint();
    try { setup = await api(`/api/projects/${encodeURIComponent(p)}/release/android/check`, { method: "POST", body: {}, action: { control, managed: true } }); }
    catch (e) { error = e.message; }
    finally { checking = false; paint(); }
  }

  async function act(request, status, cut = false) {
    acting = status;
    error = "";
    paint();
    try {
      await request();
      acting = false;
      if (current === page && page.p === p) await page.refresh(cut && "android-release-status");
    } catch (e) { error = e.message; }
    finally { acting = false; paint(); }
  }

  function paint() {
    if (!host.isConnected) return;
    const state = page.data?.android_state;
    const running = state?.running;
    const busy = acting || page.busy || page.data?.state?.running || page.data?.feature_state?.running || page.data?.made?.running;
    const edit = edits.get(p);
    const released = state?.ok ? state.finished : undefined;
    if (edit && (page.batch && edit.batch !== page.batch || released && edit.released !== released)) edits.delete(p);
    const notes = edits.get(p)?.text ?? inherited;
    const tooLong = text => setup?.canUpload && [...text].length > notesLimit;
    const disabled = text => checking || busy || page.drafting || !setup?.canCut || state?.unpushed || tooLong(text);
    const noteTip = text => {
      const count = [...text].length;
      return `${count} of ${notesLimit} characters for Play. ${!text ? "No notes will be sent." : tooLong(text) ? "Shorten the notes before cutting." : ""}`;
    };
    if (!setup && !state && !error) { patch(host, ""); return; }
    const checklist = setup && `<details class="adv" id="android-release-checklist" ${setup.items.some(item => !item.ready) ? "open" : ""}>
      <summary>Setup checklist</summary><ul class="rows">${setup.items.map(item => `<li><strong>${esc(item.title)}</strong>
        <span class="state tone-${item.ready ? "good" : "wait"}">${item.ready ? "Ready" : "Needs setup"}</span><p class="hint">${esc(item.detail)}</p></li>`).join("")}</ul>
      <p class="hint"><a href="/p/${encodeURIComponent(p)}/settings?section=release">Open Android signing in Project settings</a>.</p>
      <button type="button" class="quiet" data-android-check ${checking || running || busy ? "disabled" : ""}>Check setup again</button>
      ${checking ? '<p class="hint" role="status">Checking Android release setup…</p>' : ""}</details>`;
    const artifact = state?.android?.artifact;
    const resultClass = state?.ok === false || state?.android?.play === "failed" ? "inline-error"
      : state?.android?.play === "skipped" ? "" : "hint";
    patch(host, `<section class="card stack"><div class="sec-head actions"><h2 id="android-release-status" tabindex="-1">Android release</h2><span class="state tone-wait">Beta</span></div>
      <p class="hint">Android releases are still being set up for this app.</p>
      ${setup?.version && setup.code ? `<p>${running && state.build ? "Building" : "Next build"} ${esc(running && state.build ? state.build : setup.code)}, version ${esc(running ? state.android.version : setup.version)}</p>` : ""}
      ${acting ? `<p class="hint" role="status">${esc(acting)}</p>` : ""}
      ${!acting && state?.result ? `<div class="${resultClass} prose" role="status">${md(state.result)}</div>` : ""}
      ${state && !acting ? releaseStepper(page.data.android_progress, running, state.output, state.replaced) : ""}
      ${state?.output && !running ? `<details class="adv" id="android-release-log"><summary>Android build log</summary><pre class="log" data-log="android-release">${esc(state.output)}</pre></details>` : ""}
      ${checklist || ""}
      ${running && state.notes ? `<details class="adv" id="android-sent-notes"><summary>Reviewed Android tester notes</summary>
        <p class="source-text">${esc(state.notes)}</p></details>` : ""}
      ${running ? `<div class="actions"><button type="button" class="quiet" data-android-stop ${acting ? "disabled" : ""}>Stop Android release</button></div>` : setup ? `
      <div class="form"><label for="android-release-notes">Android notes for testers</label>
        <textarea id="android-release-notes" rows="4" aria-describedby="android-notes-count">
${esc(notes)}</textarea>
        <p class="hint" id="android-notes-count">${noteTip(notes)}</p></div>
      <p class="hint">${page.drafting ? "Wait for the tester notes to finish drafting." : setup.canUpload
        ? "Foreman sends this text to Play internal testing with the signed bundle." : "Foreman keeps the signed bundle here for download. Finish Play setup to upload future builds."}</p>
      <div class="actions"><button type="button" class="primary" data-android-cut ${disabled(notes) ? "disabled" : ""}>Cut Android build</button></div>` : ""}
      ${artifact ? `<p><a href="/api/projects/${encodeURIComponent(p)}/release/android/download" download>Download signed bundle for build ${esc(artifact.code)}, version ${esc(artifact.version)}</a></p>` : ""}
      ${state?.unpushed ? `<p class="hint">Push the Android version commit before cutting another Android build.</p>
        <button type="button" class="quiet" data-android-push ${busy || running ? "disabled" : ""}>Push it now</button>` : ""}
      ${error ? `<p class="inline-error" role="alert">${esc(error)}</p>${!setup ? '<button type="button" class="quiet" data-android-check>Check setup again</button>' : ""}` : ""}</section>`, paint);
    const on = (selector, fn) => { const button = host.querySelector(selector); if (button) button.onclick = fn; };
    const box = host.querySelector("#android-release-notes");
    const cut = host.querySelector("[data-android-cut]");
    if (box && cut) {
      box.oninput = () => {
        edits.set(p, { text: box.value, batch: page.batch, released });
        host.querySelector("#android-notes-count").textContent = noteTip(box.value);
        cut.disabled = Boolean(disabled(box.value));
      };
      cut.onclick = () => {
        const notes = box.value;
        return act(() => api(`/api/projects/${encodeURIComponent(p)}/release/android`, { method: "POST", body: { notes }, action: { control: cut, managed: true } }), "Starting Android release…", true);
      };
    }
    on("[data-android-check]", check);
    on("[data-android-stop]", event => act(() => api(`/api/projects/${encodeURIComponent(p)}/release/stop`, { method: "POST", body: {}, action: { control: event.currentTarget, managed: true } }), "Stopping Android release…"));
    on("[data-android-push]", event => act(() => api(`/api/projects/${encodeURIComponent(p)}/release/android/push`, { method: "POST", body: {}, action: { control: event.currentTarget, managed: true } }), "Pushing the version commit…"));
  }
  void check();
  return notes => {
    inherited = notes.replace(/\r\n?/g, "\n");
    const running = page.data?.android_state?.running;
    if (wasRunning && !running && !checking) void check();
    wasRunning = running;
    paint();
  };
}

export async function mountAndroidSigning(host, p) {
  if (!host) return;
  try {
    let saved = await api(`/api/projects/${encodeURIComponent(p)}/release/android/settings`);
    if (!host.isConnected || !saved.available) return;
    host.innerHTML = `<details class="adv" id="android-signing"><summary>Android release signing (Beta)</summary>
      <div class="form"><p class="hint"><a href="/p/${encodeURIComponent(p)}/release">Open the Release page</a> to check setup or cut an Android build.</p>
      <p class="hint">Use your Play upload key. Keep the keystore outside the project and Foreman folders. Foreman checks both passwords before saving them privately.</p>
      <div><label for="android-keystore">Upload keystore path on this Mac</label><input type="text" id="android-keystore" autocomplete="off"></div>
      <div><label for="android-alias">Upload key alias</label><input type="text" id="android-alias" autocomplete="off"></div>
      <div><label for="android-store-password">Keystore password</label><input type="password" id="android-store-password" autocomplete="new-password"></div>
      <div><label for="android-key-password">Upload key password</label><input type="password" id="android-key-password" autocomplete="new-password"></div>
      <p class="hint">Leave a password field blank to keep its saved password.</p>
      <div><label for="android-play-file">Play service account JSON key</label><input type="file" id="android-play-file" accept=".json,application/json"></div>
      <p class="hint" data-android-play-status></p><div class="actions">
        <button type="button" data-android-save>Save Android signing</button><button type="button" class="quiet" data-android-remove-play hidden>Remove Play key</button></div>
      <p class="hint" role="status" data-android-save-status></p></div></details>`;
    const field = selector => host.querySelector(selector);
    const path = field("#android-keystore"), alias = field("#android-alias"), storePass = field("#android-store-password"), keyPass = field("#android-key-password");
    const play = field("#android-play-file"), save = field("[data-android-save]"), remove = field("[data-android-remove-play]");
    const status = field("[data-android-save-status]");
    const fill = () => {
      path.value = saved.path; alias.value = saved.alias;
      storePass.placeholder = saved.store_password_set ? "Saved" : "";
      keyPass.placeholder = saved.key_password_set ? "Saved" : "";
      storePass.value = keyPass.value = play.value = "";
      field("[data-android-play-status]").textContent = saved.play_email ? `Saved for ${saved.play_email}. Choose a file to replace the key.`
        : "Choose the key file to enable Play upload. Leave this empty for downloads only.";
      remove.hidden = !saved.play_email;
    };
    fill();
    async function submit(removePlay) {
      save.disabled = remove.disabled = true;
      status.textContent = "Checking Android signing…";
      try {
        const fields = {};
        if (removePlay) fields.remove_play = true;
        else {
          if (path.value !== saved.path || alias.value !== saved.alias || storePass.value || keyPass.value) {
            Object.assign(fields, { path: path.value, alias: alias.value, store_password: storePass.value, key_password: keyPass.value });
          }
          if (play.files[0]) {
            if (play.files[0].size > 32768) throw new Error("Choose a Google Play service account JSON key file.");
            fields.play_file = await play.files[0].text();
          }
        }
        saved = await api(`/api/projects/${encodeURIComponent(p)}/release/android/settings`, { method: "PUT", body: fields, action: { control: removePlay ? remove : save, managed: true } });
        fill();
        status.textContent = "Android signing settings saved.";
      } catch (e) { status.textContent = e.message; }
      finally { save.disabled = remove.disabled = false; }
    }
    save.onclick = () => submit(false);
    remove.onclick = () => submit(true);
  } catch (e) { host.innerHTML = `<p class="hint" role="alert">${esc(e.message)} Reopen Project settings to try again.</p>`; }
}
