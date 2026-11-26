import { view, loadingLine, showKnowledge } from "./app.js";
import { esc } from "./view-helpers.js";

export const search = {
    async load() {
      const q = new URLSearchParams(location.search).get("q")?.trim();
      document.title = "Search knowledge — Foreman";
      view.innerHTML = `<h1>Search knowledge</h1>
        <form class="form" role="search" aria-label="Search all projects" action="/search">
          <label for="knowledge-query">What do you want to find?</label>
          <input type="search" id="knowledge-query" name="q" value="${esc(q)}" required aria-describedby="knowledge-search-hint"${q ? "" : " autofocus"}>
          <p class="hint" id="knowledge-search-hint">Enter words or a quoted phrase to find notes, research, project maps and finished tasks across all projects.</p>
          <button>Search</button>
        </form>
        ${q ? `<h2 class="knowledge-results">Results for “${esc(q)}”</h2>` : ""}<div class="knowledge-results" aria-live="polite">${q ? loadingLine : ""}</div>`;
      if (!q) view.querySelector("#knowledge-query").focus({ preventScroll: true });
      if (q) await showKnowledge(view.querySelector("div.knowledge-results"), q);
    },
    refresh() {},
  };
