# Worker implementation plan

Build in the server process using ForemanStore locks and notifications, with no UI changes or new dependencies.

1. Probe both CLIs before runner implementation. Record observed failures, help flags and available SDK event definitions. Add parser tests for final responses, usage, activity and subscription pauses.
2. Add compatible settings for model rules, concurrency and configured executable commands. Implement sanitized subprocesses, process-group cancellation, JSONL transcripts and receipts.
3. Implement queue/recovery, read-only plans, worktrees/setup, execution, independent checks/base comparison, review/fix, results/learnings and owner actions. Persist budget checkpoints and CLI pauses across restarts.
4. Exercise real git repos and configured fake CLI processes: ready, setup failure, retry, fix, budget, restart, approval/review, cancellation and subscription pause. Integrate startup/shutdown and SSE activity.
5. Run npm test on Node 26, document permissions/configuration and the exact real trial. Commit small steps on main. If sandbox/sign-in blocks the real trial, report it under Not verified here.

Keep old array model_rules and limits.max_parallel readable. New object model_rules uses plan/execute/review, project overrides use the same shape. Every retry resets the budget window and gets a fresh CLI session in the existing worktree. Base is an immutable default-branch commit. Baseline checks run in a separate temporary worktree.
