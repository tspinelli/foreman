# Review follow-up for foreman-0174

## Existing test updates

| Key | File | Existing test | Reason tied to the approved plan |
| --- | --- | --- | --- |
| U1 | `test/providers.test.ts` | Codex signed out takes the task from planning to Ready | Use a distinct patch for the post-sign-in task so the plan's absorbed-work guard does not stop it on the earlier open branch. The test still verifies sign-in recovery, use of Codex, and arrival at Ready. |
| U2 | `test/diff.test.ts` | Copy from branch approves the recorded patches while other imports still stop review | Verify both sides of plan item 1. The approved branch copy passes, and a later unrelated import stops review. |
| U3 | `test/diff.test.ts` | review diffs include only the explicitly shared secret-looking file | Verify the plan's explicit-sharing boundary for prompt diffs. The shared file appears and the unshared sibling stays excluded. |
| U4 | `test/server.test.ts` | HTTP lifecycle creates, plans, approves, checks, retries and accepts a task | Set the project's base to the fixture's `main` branch because the plan anchors the owner diff at the fork point with the configured project base. The test still checks that the branch diff is available after the worktree is removed. |
| U5 | `test/build-errors.test.ts` | legacy recovery protects the checkout and check repair reruns the current check without coding | Set the project's base to the fixture's `main` branch because the plan uses the configured project base to find the fork point for changed-file detection. This keeps the recovery test exercising checkout protection and check-only repair. |
| U6 | `test/context.test.ts` | selected rules share a task and merge onto current rules while conflicting removals fail | Verify the plan's treatment of rules only the owner can satisfy. A Try it replay requirement is flagged as an owner check under “how to check it,” and an ordinary rule keeps its original rationale. |
| U7 | `test/reviews.test.ts` | finding outcomes use numbered reviewer evidence and exclude reused reviews | Verify the plan's distinct review outcome for findings the arbiter rules wrong. The result increments `arbiter-overruled` and leaves the owner's `overruled` count at zero. |
