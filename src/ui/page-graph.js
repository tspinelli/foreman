import { projectName, view, trail, loadingLine, go } from "./app.js";
import { api } from "./view-helpers.js";

// The Graph page. It shows the earlier graph (graph.js). The living map (living-map.js) is switched off
// until it lays out a large project properly: on 1,500 files it drew one thin unreadable column.
export const graph = {
  async load({ p }) {
    document.title = "Graph — " + projectName(p);
    view.innerHTML = `<div class="page-head">${trail([`/p/${p}`, projectName(p)])}<h1>Graph</h1><p class="lede">How notes, tasks and files connect.</p></div><div id="graph-host">${loadingLine}</div>`;
    const host = document.getElementById("graph-host");
    const { mountGraph } = await import("./graph.js");
    if (host.isConnected) this.graph = mountGraph(host, { project: p, api, go });
  },
  async refresh() { this.graph?.reload(); },
  unmount() { this.graph?.unmount(); },
};
