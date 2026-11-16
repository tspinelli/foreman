# Brief 19 — Foreman design pass

Implemented on `polish` and committed as `d4544a6` (`Polish Foreman pages with calm cards and semantic tones`). Nothing was pushed. This report is in the existing ignored `.build` directory, written after the commit as requested.

## Tokens and components

- Kept the existing body, display and monospace families, spacing scale `--s1` through `--s7`, and radius scale. Card interiors use `--s5` (phone: `--s4`); separate cards use `--s6`.
- Kept `.tone-good`, `.tone-wait`, `.tone-bad`, `.tone-info`, `.tone-quiet` and their `--tone` contract. `.tone-card` mixes a 9% tone surface and 32% border with `--sheet`; `.state` uses 14% and 30%, with readable `--ink` text. Counts and usage totals use related sheet-based tints and tabular figures. Meaning always has a word beside it.
- Darkened the light-theme `--good` to `#23734f` for better text contrast. Both dark-theme token blocks remain identical. Focus now uses a solid accent outline.
- `.sheet` puts a card heading and its content on one surface; direct inner rows, prose and tables lose redundant shells. `.section-group` leaves a collection of independent cards separate. Owner decision tickets retain the meaningful shadow; reference surfaces are quieter.
- `.meta-line` separates facts with wrapping space; `.inset-top`, `.actions.compact`, `.actions.flush`, `.short-field`, `.push-end` and `.bar-column` replace fixed inline layout declarations.
- `.tools` / `.tool` form an equal-height project tool grid. `.project-form`, `.workflow`, `.save-card` and `.note-nav` organize the settings and notes surfaces.
- Preserved the project colours, monogram, chip and dot. The monogram's existing white is now a token (`--project-letter`) with no visual change. The summary template and its `.stats`, `.stat`, `.sum-*` component rules were preserved; one phone-width override lets its existing two-column rows stack.
- Removed the obsolete `.panel.needs`, `.form-sec` and styled-live-check workaround. No coloured card-edge stripes, decorative gradients, all-caps eyebrows or appended link arrows were introduced. The independent graph style block was untouched.

## Pages

- **Board:** the heading and owner decisions lead, followed by the existing summary card. Decision cards have larger friendly titles, more breathing room and amber/red surface tones. Working rows retain project dots, live activity hooks and named states. Projects and recently finished work are quieter; Add a project remains dashed. Empty states explain how work will appear.
- **Project home:** kept the monogram/name. Equal tool cards have a name and short description; Context counts open proposals from the existing overview response, and Release counts accepted tasks without a build. The new-task composer has its own heading and labelled title field. Task lists use the shared card/row rhythm.
- **Task:** project chip and Jira key sit below the title. Every state has one tinted status panel with the sentence and original actions. Try it and How to check it remain separate cards. Tabs have comfortable hit areas and a full-surface selected treatment. Checks use semantic result pills and separate output folds, Plan has a document sheet, History has quiet timeline markers, and usage stays in its scrolling table.
- **Jira tickets:** key and title are separate elements; queue choice, metadata and Jira link wrap naturally. The queue is a distinct informational card. Open tickets read as documents with comfortable padding; all ticket/import/mark-done controls remain in place.
- **Release:** separate going-out, amber pre-flight, notes/Cut, running/result, shareable-output and storage surfaces. Successful and failed results have green/red tones. Pre-flight heading is shorter, with its issue count and explanation beneath it. Stored-file actions sit beside filenames and the facts wrap below.
- **Context:** proposed changes come before the review/reference material. Each proposal has its own amber card; rules and skill facts use separate metadata elements. Rules, skills, link import and scorecard retain their original controls and folds.
- **Notes:** note navigation and creation sit in a quiet sidebar card; the document or editor is its own card. Removed the nested prose panel and improved empty-note guidance.
- **Usage:** filters have a card, totals use muted semantic tiles, and project-scoped results carry the existing project chip. Where the tokens went has a concise summary card, separate breakdown/rework cards and spaced numeric labels. Tables scroll within their surfaces.
- **Settings:** Appearance, How work runs, Morning summary and Start when you log in each have their heading inside their card, with their existing save/actions at the end.
- **Project settings / Add a project:** folder, identity, advanced setup/checks/trying/releases, agents, Jira connection, Jira workflow and Telegram each get a distinct section. Preserved the existing single project submission and the independent connection saves. No new saving behavior was added.
- **Chat:** heading, conversation and composer share a clear card. Speaker/time metadata is separated, empty conversation guidance is explicit, and project chat's task/reset controls have their own continuation card.
- **Diff:** kept the review layout and all line-comment controls; the toolbar now has its own quiet card and comment actions use shared spacing.
- **Graph and missing page:** reviewed the existing shell; graph module, graph view and complete graph stylesheet block were left unchanged. The missing-page view already has a clear heading and route back to the board.

## Verification

- Passed `node --check` separately for `app.js`, `chat.js`, `diff.js`, `insights.js` and the unchanged `graph.js`.
- `npm test`: **83 passed, 0 failed**, no skips or cancellations.
- `git diff --check` passed.
- Source comparison confirmed no original `id`, `data-*` or `href` attributes were removed, and literal event selector calls are unchanged. Confirmed the graph view/style block and `summaryCard()` are unchanged.
- No UI tests were added or run. No browser or real server was started, port 4317 was not used, and the owner's data and credentials were not read. No server files or other worktrees were changed.

## Check by eye

There was no browser review, so rendered appearance and contrast still need a visual check:

1. Light, dark and system themes at desktop and 320–390px phone widths: long headings, tool counts, wrapped buttons, project colours and quiet text contrast.
2. Board decision hierarchy, the summary below decisions, summary row stacking, project drag/focus treatment and the dashed Add a project card.
3. Task states (working, questions, plan-ready, ready, stuck, done, cancelled), Try it output, check details/log folds, tab wrapping, timeline and horizontal usage-table scrolling.
4. Long Jira titles, selected queue, expanded ticket comments/images and mark-ready controls.
5. Release pre-flight problems, running logs, successful/failed results, shareable outputs and long stored filenames; verify the full-surface tones stay restrained in both themes.
6. Notes sidebar stacking and editor width; usage/scorecard tables; settings Advanced disclosure, Jira workflow sections and independently saved connections.
7. Long chat replies and code blocks, diff toolbar/file headers on narrow screens, and line-comment editing.
8. Keyboard focus throughout, reduced-motion mode, and live rerenders while typing, scrolling logs or keeping details open. Source hooks were retained, but these interactions were not exercised in a browser.
