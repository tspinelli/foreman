# Brief 9 implementation

Use the existing project/task file contracts and worker flow; keep UI unchanged.

1. Add isolated contract tests for shared ignored inputs (including mixed folders and source isolation),
   target selection/process lifecycle, and fake-agent check steps. Run them failing first.
2. Extend project validation/suggestions and add safe clone/copy of missing ignored entries. Apply after
   setup, before existing-worktree checks/try, and before baseline dependency reuse.
3. Add generic Try-it command lifecycle and HTTP routes: one active group, bounded output, target/mode
   reason, stop on owner actions/shutdown. Keep task state and usage unchanged.
4. Extend coder JSON/prompt/result and Telegram. One missing-check-steps request, never a gate fix round.
5. Run npm test using temporary fixtures, review diff, write done note, attempt requested commit.

Interpretations: mixed tracked folders are containers only; every copied leaf must be ignored. Never
follow source or destination symlinks. Fast/full selection considers project-relative changed files.
