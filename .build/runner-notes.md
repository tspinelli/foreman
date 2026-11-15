# Runner probes — 2026-11-14

Before writing runner code, invoked both commands in a fresh `/tmp/foreman-cli-probe-*` git repository with prompt `Reply with exactly the word hello. Do not use tools or change files.` Child environment stripped API keys, auth/access tokens, secrets, cloud credential selectors and the nested Claude marker; no credential files were read or printed.

- `claude -p "$prompt" --output-format stream-json --verbose`: exit 1. Observed `system/init`, `assistant`, `result` JSON lines. `session_id` appears at top level. Assistant has `message.content: [{type:"text",text:"Not logged in · Please run /login"}]`, `error:"authentication_failed"`, `is_api_error_message:true`. Final `result` has `is_error:true` **even though subtype is `success`**, `result:"Not logged in · Please run /login"`, `terminal_reason:"api_error"`. `usage` contains `input_tokens`, `cache_creation_input_tokens`, `cache_read_input_tokens`, `output_tokens` (all zero here). Do not treat subtype alone as success.
- `codex exec --json "$prompt"`: exit 1, no stdout events. Stderr: `Error: failed to initialize in-process app-server client: Operation not permitted (os error 1)`. Its help confirms JSONL, sandbox `read-only`/`workspace-write`, model selection, stdin prompt, `--ephemeral`, `--ignore-user-config`. No successful Codex output was observable here.

`claude --help` confirms stream-json requires print, `--verbose`, `--permission-mode`, `--permission-prompts none`, `--allowedTools`, `--tools`, `--setting-sources`, `--strict-mcp-config`. Installed `@anthropic-ai/claude-code/sdk-tools.d.ts` confirms Read/Edit/Write `file_path`, Bash `command`. Installed Codex companion `scripts/lib/codex.mjs` documents command execution, file changes and agent message items (app-server camelCase variant). Parsers also tolerate the documented exec JSONL snake_case equivalents: `thread.started.thread_id`, `item.started`/`item.completed.item` with `agent_message.text`, `command_execution.command`, `file_change.changes[].path`, and `turn.completed.usage` with `input_tokens`, `cached_input_tokens`, `output_tokens`.

Claude tool events are assistant content blocks `type:"tool_use", name:"Read"|"Edit"|"Write"|"Bash", input:{...}`. Final response comes from result.result (or structured_output); cumulative result.usage overrides per-message usage to avoid double counting. Input receipts include uncached + cache-created + cache-read Claude input; cached is its cache-read subset, matching Codex's inclusive input convention. Unknown events remain in the transcript and are ignored by the parser.

No subscription limit was triggered. Recognize explicit rate/usage limit codes or error text, and authentication failures, only in error/final error contexts (never arbitrary tool output). Honor parseable reset timestamps; otherwise retry in 15 minutes. Network requests to the public docs were blocked; connector documentation fetches required unavailable approval. Reference URLs for outside verification: https://developers.openai.com/codex/noninteractive/ and https://platform.claude.com/docs/en/agent-sdk/streaming-output . Successful tool/final shapes still require the outside-sandbox trial.

Implementation additionally tolerates rejected Claude `rate_limit_event.rate_limit_info`, epoch reset fields, ISO reset times and `resets 5pm (America/New_York)` clock text. These are compatibility paths, not quota events observed in the probe. Fixed runner permissions use safe/restricted Claude mode and explicit subscription login; see README. The Codex sandbox receives shared worktree git metadata as an additional writable directory; the worker can save a final local commit if the CLI leaves changed work uncommitted.

## Brief 6 — installed help checked 2026-11-15

Ran `claude --help`, `codex exec --help`, `codex exec resume --help` in the side checkout.
Claude: `claude -p --resume SESSION --output-format stream-json --verbose …` reads the
new prompt from stdin. Read-only uses `--permission-mode plan --permission-prompts none
--tools Read,Glob,Grep --allowedTools Read,Glob,Grep --safe-mode --restricted
--strict-mcp-config --setting-sources ''`; no shell or write tools are available.
Codex: `codex exec resume SESSION - --json --ignore-user-config -m MODEL
-c sandbox_mode="read-only" -c approval_policy="never"`. `resume` has no `--sandbox`
option; config overrides are supported. Writable resume uses `sandbox_mode="workspace-write"`.
Fresh turns keep `exec --sandbox …`; neither path uses `--ephemeral`, so session IDs can resume.
Only explicit missing/unsupported-session errors fall back to fresh execution primed with history;
authentication/subscription and other failures must retain their normal handling.
Isolated real probes used temporary `/tmp/foreman-chat-cli-*` and `/tmp/foreman-chat-resume-*`
repositories, subscription-only environment filtering, no owner project, and read-only tools.
Claude fresh read-only turns succeeded (including `haiku`) with the requested marker and no file edits.
An initial probe exposed a pre-existing argument trap: the variadic `--allowedTools` consumed a trailing
positional prompt. Both CLIs now receive prompts on stdin (Codex has the explicit `-` argument).
Claude resume then reported `No conversation found with session ID: …` in this sandbox. A real
resume attempt followed by a fresh turn primed with the earlier messages succeeded and recalled the
marker; its session ID changed, as expected for fallback. A first unprimed resume trial timed out
at 15 seconds; the later history-primed fallback completed within 30 seconds.
Codex exited 1 before events: `failed to initialize in-process app-server client` (the earlier
runner probe reported `Operation not permitted`). Successful native resume and writable resume
still need the exact outside-sandbox trials in `.build/brief-6-done.md`.
The runner waits for session initialization before interrupting an early turn, interrupts between
completed tool events (tracking concurrent tools), and forces termination within 20 seconds.
