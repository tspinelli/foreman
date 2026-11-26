import { go } from "./app.js";

export const tickets = {
    async load({ p }) {
      return go(`/p/${encodeURIComponent(p)}`);
    },
    async refresh() {}, paint() {},
  };
