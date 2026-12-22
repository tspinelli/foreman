# Follow-up task from foreman-0666

Tony accepted foreman-0666 (new-model alert with a recommendation) on 2026-12-21 and asked for the remaining review findings to go into one follow-up task. This is that task. Add it to the Foreman backlog as written, then delete this file.

## Title

New-model recommendations: include rules that come from Foreman's built-in defaults

## Request

The new-model card compares a new model only with rules that are saved in settings. When a global rule is not set, Foreman still routes work through a built-in default model, and the research never sees it. The card then cannot compare the new model with that default or suggest switching it.

- In `src/server/model-recommendations.ts`, `configuredRules` lists stored rules only and skips rules with no model. Work out the effective global rule for each step first (the same defaults routing uses through `modelRule` in `src/worker/config.ts`), then include those rules in the research prompt and in the card's suggested rule changes.
- Keep project inheritance as it is: a project with no rule of its own is covered by the global row, not listed again.
- Keep the card read-only: Not now and Dismiss only, no code that writes settings.
- Add one focused test: with no saved global rules, the research prompt and the card list the default global rules.

## Why it was left out

Every finding still open at the last review of foreman-0666 was this same gap (requirements 2, 6, 8 and 9, for global defaults only). Tony's global rules are now set explicitly, so nothing is missed today. It matters again if a global rule is cleared or on a fresh install.
