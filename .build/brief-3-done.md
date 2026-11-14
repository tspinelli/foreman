# Brief 3 — projects, login, Jira and Telegram

Built in order with separate commits:

- Part A `875dea5`: repository inspection and suggestions; validated unique project creation/partial
  update; public settings read/update with explicit redaction; optional jira_key on direct tasks.
- Part B `7b5e387`: macOS LaunchAgent installer/uninstaller, npm scripts and README instructions.
  Scripts generate/remove the plist and print launchctl commands. No agent was installed or launched.
- Part C `f391909`: verified Jira credentials, private atomic secrets, ticket cache/search, idempotent
  import with ADF/public comments/images, best-effort internal-only status/comment sync and sync:false.
- Part D (this commit): owner/chat pairing, reconnecting Telegram long polling, project forum topics,
  persisted message routing and notification deduplication, board actions/reply notes, photos, /new,
  /status and /tickets import. All owner actions use the same guarded core transitions as HTTP.

No UI files or dependencies changed by this work. Concurrent UI/prompt commits belong to other work.
All new endpoint examples were appended to api-shapes.md before their implementation. Tests used only
throwaway repositories/data and ephemeral ports (or paired HTTP streams with non-production ports).
No calls to real Jira/Telegram, ./data writes, port 4317 trials or launchctl invocations were performed.

## Verification

`PATH=/opt/homebrew/bin:$PATH npm test` is the complete suite. Fake HTTP services cover Jira verification,
ADF, cache/import-once/images/internal comments/failure isolation/sync-off and Telegram pairing,
non-owner rejection, project topics, needs-you/buttons/reply notes, original-command photo replies,
restart routing/no duplicate alerts, Jira imports, /new photos, done/status and polling recovery.
Login generation uses a temporary home and checkout. Settings tests verify redaction and secret mode.
Final full run: **39 tests passed, 0 failures, about 35 seconds**. `git diff --check` is clean.
Read-only review found two issues, both fixed and independently rechecked: first launch after the
installer creates logs, and secret temporary filenames missing ignore coverage. Regression tests
cover both; secret writes use mode-600 hidden temporary files with ignore rules installed first.
The test fixture also stops polling services before deleting their temporary data directory.
No remaining review blockers.

## Not verifiable without real tokens

Real Atlassian credentials, HELP permissions, Jira workflow transitions/internal JSM comment behavior,
real attachment redirects, Telegram BotFather permissions, actual forum topic creation and real mobile
button/reply rendering remain owner checks. Fake HTTP checks the payload/file/state contracts.
macOS launchd startup was intentionally not installed or exercised. The existing running app must be
restarted by its owner to load these changes; this task did not interrupt it.

## Exact owner steps — Jira

1. Restart Foreman from this checkout when convenient. Open Settings → Jira. Enter the Cloud site
   origin (for example https://your-site.atlassian.net), your Atlassian email and an API token.
   Save; successful verification reports configured. An unsuccessful save preserves the old connection.
2. Give that account HELP issue/attachment read, comment and transition permissions, including internal
   Service Management comments. Link the Foreman project with `jira: { project: "HELP" }` through project
   settings, `PUT /api/projects/<id>`, or its project.md front matter. The Jira site comes from secrets.
3. List `GET /api/projects/<id>/jira/tickets?refresh=1`, pick a HELP key, then
   `POST /api/projects/<id>/jira/tickets/HELP-57/import` with `{}`. Open the resulting task and verify
   its request/comments/images. Re-importing the key returns the same task.
4. Run a chosen task. Confirm first start moves to an available In Progress status and posts an internal
   start comment. Confirm ready posts the result/how to test internally and accept posts “Accepted.”
   without resolving the ticket. Set `jira.sync: false` to disable all outbound writes for a project.
   Disconnect with `DELETE /api/settings/jira` to forget credentials.

## Exact owner steps — Telegram

1. In Telegram, create a bot using @BotFather `/newbot`. Paste the token into Foreman Settings → Telegram
   and connect (or PUT /api/settings/telegram with `{ "token": "<bot token>" }`). Read the returned
   bot username and six-digit pairing_code. Do not paste the token into tasks or project.md.
2. Choose ONE private chat or forum group. For a group enable Topics, add the bot as an administrator
   with Manage Topics and Send Messages permissions, then pair there. For private chat open the bot.
   From your own Telegram account send `/pair <six-digit code>` and wait for “Paired.” The first matching
   sender/chat wins. GET /api/settings then reports configured. Other people are ignored.
3. Let a task reach plan-ready, ready or stuck in Foreman. In a forum group the bot creates the project's
   topic on demand. In a private chat its messages carry the project name. Use its buttons; for a change
   or retry note reply to “Send your note as a reply to this message.” Plain replies to task messages
   also follow the current needs-you action. Confirm used buttons disappear and done sends one message.
4. In a project topic send `/new Fix scrolling` with the request on following lines. In private chat
   send `/new <project-id>: Fix scrolling`. Include a photo or reply with photos to the original command
   or bot task message. If group privacy hides replies to user messages, use BotFather `/setprivacy`
   to disable privacy and re-add the bot; Foreman still obeys only your account.
5. Use `/status`. Use `/tickets` in a linked project topic (private: `/tickets <project-id>`) and click
   Import for a HELP ticket. Keep Foreman running for polling; no webhook/tunnel is needed. Reconnect
   the token in Settings to reset pairing/change chats, or DELETE /api/settings/telegram to forget it.

Optional login startup: after selecting Node 26, run `npm run install-login-item`, stop the manually
running Foreman, and run the single printed bootstrap command yourself. Remove with
`npm run uninstall-login-item` followed by its printed bootout command. See README for log locations.
