import { view } from "./app.js";

export const missing = { async load() { view.innerHTML = `<div class="page-head"><h1>That page doesn't exist</h1><p class="lede"><a href="/">Go to the board</a></p></div>`; }, async refresh() {}, paint() {} };
