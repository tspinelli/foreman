# Brief 3 implementation

Follow the supplied brief in four commits, with API contracts appended before each part.

A. Add repository inspection, validated project create/update, redacted settings read/update,
   and jira_key task input. Test the HTTP contracts using temporary repositories/data.
B. Add explicit login-item install/uninstall scripts and README instructions. Generate only;
   never invoke launchctl. Check plist generation against a temporary home.
C. Add a fetch-based Jira client, atomic private secrets, cached tickets, idempotent imports,
   ADF rendering and best-effort transition notifications. Fake HTTP verifies imports and failures.
D. Add a fetch-based Telegram poller, persisted pairing/topic/message routing, shared core actions,
   reply notes, ticket import and photo task creation. Fake HTTP verifies owner-only interaction.

Integration choices: external services subscribe to saved core transitions, with asynchronous serialized
work outside task locks. HTTP and Telegram use ForemanStore transitions. Secrets are separate from
public settings, mode 600 at creation and on replacement. Remote errors use safe local sentences,
never remote bodies/URLs/credentials. Connection clients accept explicit transport options for fake
HTTP servers; production defaults are official endpoints. No UI changes or dependency additions.

Review focus: partial updates preserve existing settings; repository subdirectories cannot escape;
concurrent imports create one task; first-start sync is recorded; owner replies cannot act on stale
states; reconnects and duplicate delivery do not spam actions; attachments have bounded size.
