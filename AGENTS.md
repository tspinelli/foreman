# Project context

## UI standards

- All UI lives in `src/ui/`, with one stylesheet, `styles.css`. Use its tokens (`--accent`, `--soft`, `--line`, `--s1`–`--s7`, `--r-*`) and existing classes. Do not add one-off colours or spacing.
- Collapsible sections use `<details class="adv">` to show a disclosure triangle and an accent summary. `details.more` is only for inline "show more" links inside text, never section or group headers.
- Anything clickable must look clickable when idle through a pointer cursor, accent colour or disclosure marker, not only on hover or when open.
- Reuse existing patterns before adding new ones: `.rows`, `.card`, `.sec-head`, `button.quiet`/`.primary`, `.hint`, `.empty`.
- Use the available width: pages fill up to `--measure` on wide screens, grids use `auto-fit`/`auto-fill` with `minmax(min(100%, Xrem), 1fr)` so they gain columns when wide and collapse to one on narrow screens, and running text keeps a readable max-width (~52rem).
- Support both light and dark themes. Use tokens only, and keep the two dark blocks in `styles.css` identical.
- Preserve keyboard and screen-reader access: use real buttons and links, `aria-expanded` on toggles, and visible focus.
<!-- foreman:start -->
- Put tests directly in test/ and name them <topic>.test.ts. Do not add subdirectories for tests.
- Name shared test helpers test/<kind>-fixture.ts, and reuse an existing fixture (context, http, integration, process, server) before adding a new one.
- Put non-TypeScript test assets in test/fixtures/.
<!-- foreman:end -->
