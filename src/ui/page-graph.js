import { projectName, view, trail, projectNav, loadingLine, go } from "./app.js";
import { api } from "./view-helpers.js";

export const graph = {
  async load({ p }) {
    this.p = p;
    document.title = "Graph — " + projectName(p);
    view.innerHTML = `<div class="page-head">${trail([`/p/${p}`, projectName(p)])}<h1>Graph</h1><p class="lede">How notes, tasks and files connect.</p>${projectNav(p, "graph")}</div><div id="graph-host">${loadingLine}</div>`;
    const host = document.getElementById("graph-host");
    const { mountGraph } = await import("./graph.js");
    if (host.isConnected) this.graph = mountGraph(host, { project: p, api, go });
  },
  async refresh() { this.graph?.reload(true); },
  unmount() { this.graph?.unmount(); this.graph = null; },
};
