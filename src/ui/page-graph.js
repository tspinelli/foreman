import { projectName, view, trail, loadingLine, go } from "./app.js";
import { api } from "./view-helpers.js";

export const graph = {
  async load({ p }) {
    const living = new URLSearchParams(location.search).get("view") === "living";
    const path = `/p/${encodeURIComponent(p)}/graph`;
    document.title = "Graph — " + projectName(p);
    view.innerHTML = `<div class="page-head">${trail([`/p/${p}`, projectName(p)])}<h1>${living ? "Living map" : "Graph"}</h1><p class="lede">How notes, tasks and files connect.</p><a href="${living ? path : path + "?view=living"}">${living ? "Back to the original graph" : "Try the living map"}</a></div><div id="graph-host">${loadingLine}</div>`;
    const host = document.getElementById("graph-host");
    const { mountGraph } = living ? await import("./living-map.js") : await import("./graph.js");
    if (host.isConnected) this.graph = mountGraph(host, { project: p, api, go });
  },
  async refresh() { this.graph?.reload(); },
  unmount() { this.graph?.unmount(); this.graph = null; },
};
