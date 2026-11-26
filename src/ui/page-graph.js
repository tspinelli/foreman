import { projectName, view, trail, loadingLine, go } from "./app.js";
import { api } from "./view-helpers.js";

// The Graph page. The map itself lives in living-map.js and is loaded when the page opens.
export const graph = {
  async load({ p }) {
    document.title = "Graph — " + projectName(p);
    view.innerHTML = `<div class="page-head">${trail([`/p/${p}`, projectName(p)])}<h1>Graph</h1><p class="lede">How notes, tasks and files connect.</p></div><div id="graph-host">${loadingLine}</div>`;
    const host = document.getElementById("graph-host");
    const { mountGraph } = await import("./living-map.js");
    if (host.isConnected) this.graph = mountGraph(host, { project: p, api, go });
  },
  async refresh() { this.graph?.reload(); },
  unmount() { this.graph?.unmount(); },
};
