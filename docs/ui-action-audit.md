# UI action audit

This source audit lists API-backed controls by file under `src/ui/`. Each row describes a control or a distinct mode of a control. Repeated instances for particular tasks, projects, models or devices appear once. Labels with variable names, counts or branch names use descriptive placeholders. The file identifies the handler or the template that defines the control.

“Working…” is the shared fallback. “Disabled” means the screen disables controls without a separate progress label. Project fields describe automatic saves in Project settings. The Add project form sends its fields together. Background polling, ordinary navigation and local edits that make no request are excluded.

| File | Label | Operation | Pending feedback | Completion feedback |
| --- | --- | --- | --- | --- |
| page-board.js | Drag project | Save order and folder | Saving folders… | Confirmed arrangement |
| page-board.js | Option + Left or Right | Reorder projects | Saving order… | Confirmed order |
| page-board.js | Create folder | Add group | Saving folders… | New folder |
| page-board.js | Save name | Rename group | Saving folders… | New name |
| page-board.js | Delete folder | Remove group | Saving folders… | Folder removed |
| page-board.js | Remove from folder | Remove membership | Saving folders… | Ungrouped project |
| page-board.js | Move to front | Prioritize task | Moving to the front… | Fresh queue and confirmation |
| page-board.js | For 1 day | Snooze row | Saving snooze… | Snoozed |
| page-board.js | For 1 week | Snooze row | Saving snooze… | Snoozed |
| page-board.js | Until I reopen it | Snooze row | Saving snooze… | Snoozed |
| page-board.js | Wake | End snooze | Saving snooze… | Active row |
| page-board.js | Show more finished tasks | Fetch older work | Loading finished tasks… | More rows |
| page-board.js | Dismiss suggestion | Dismiss notice | Dismissing… | Updated notices |
| page-board.js | Dismiss all | Dismiss a group of review follow-ups | Dismissing… | Group removed from the refreshed suggestions |
| page-board.js | Add to backlog | Create suggested task | Creating task… | Task opens or one error |
| page-board.js | Add all N to the backlog as one task | Create one task from a group of review follow-ups | Creating task… | Task opens or one error |
| page-board.js | Start the update | Create feature update | Creating task… | Update opens |
| page-board.js | Dismiss model notice | Acknowledge models | Dismissing… | Notice removed |
| model-recommendation.js | Not now | Snooze recommendation | Working… | Updated cards |
| model-recommendation.js | Dismiss | Remove recommendation | Working… | Updated cards |
| upgrade-notice.js | Test again | Test subscription | Checking subscription access… | Notice removed or result |
| low-risk.js | Undo | Preview and confirm revert | Checking eligibility then starting undo | Undo task opens |
| low-risk.js | Land low-risk changes without waiting | Set policy | Saving low-risk settings… | Saved policy |
| low-risk.js | Folder checkbox | Set scope | Saving low-risk settings… | Saved folders |
| app.js | Drop folder | Find path | Looking for folder… | Setup or path choices |
| app.js | Undo this change disclosure | Preview revert | Checking the landing commit… | Diff or refusal |
| app.js | Undo the feature disclosure | Preview revert | Checking the landing commit… | Diff or refusal |
| app.js | Undo this change | Revert commit | Working… | Undo task |
| app.js | Undo the feature | Revert feature | Working… | Undo task |
| app.js | Make a task to undo it | Prepare revert | Working… | New task |
| app.js | Ask an agent to prepare the undo | Prepare revert | Working… | New task |
| app.js | Check for updates now | Check CLI versions | Checking… | Version status |
| app.js | Update | Update CLI | Checking… | Update status |
| app.js | Test again | Retest CLI | Checking… | Test result |
| app.js | Check now | Check Foreman version | Working… | Version card |
| app.js | Update now | Apply update | Updating… | Update status |
| app.js | Restart now | Restart Foreman | Restarting… | Restart status |
| app.js | Restart | Restart for Node | Restarting… | Restart status |
| app.js | Go back to the previous version | Restore version | Switching versions… | Rollback status |
| app.js | Dismiss update | Acknowledge update | Dismissing… | Card removed |
| app.js | Show the output | Read log | Loading… | Check output |
| app.js | Review findings | Read review | Loading review | Findings |
| app.js | Agent commands | Read console | Loading commands… | Live output |
| app.js | Send answers | Submit answers | Sending… | Next stage |
| app.js | Cancel and clean up | Stop and remove copy | Cancelling… | Cancelled state |
| app.js | Cancel batch | Stop batch | Cancelling… | Updated batch |
| app.js | Choose this | Submit decision | Queuing… or Marking Ready… | Next stage |
| app.js | Named decision option | Submit choice | Queuing… on chosen button | Next stage |
| app.js | Continue with my answer | Submit own choice | Queuing… | Updated stage |
| app.js | Stop here, nothing more needed | Finish decision | Finishing… | Finished |
| app.js | Stop here and get the code ready to land | Start checks | Finishing… | Checks or completion |
| app.js | Finish without landing | Preserve branch | Finishing… | Unlanded result |
| app.js | Research this | Follow up | Researching… | Live research stage |
| app.js | Close this research | Finish research | Finishing… | Completed report |
| app.js | Close feature Try it | Close trial | Closing… | Closed task |
| app.js | Accept and land | Accept work | Accepting… | Landing or completion |
| app.js | Accept and land | Accept with build | Accepting… | Landing and Jira status |
| app.js | Ask for changes | Submit changes and files | Sending… | Work resumes |
| app.js | Try again | Retry task | Starting again… | Next stage |
| app.js | Push again | Retry push | Pushing… | Landing status |
| app.js | Run checks again | Retry checks | Starting again… | Live checks |
| app.js | Try again with this note | Retry with guidance | Starting again… | Updated stage |
| app.js | Ask for changes | Revise resolution | Starting again… | Merge resumes |
| app.js | Accept and land | Accept resolution | Applying… | Landing |
| app.js | Approve anyway (fails its checks) | Accept resolution | Applying… | Landing |
| app.js | I'll resolve it myself | Record manual choice | Saving… | Instructions |
| app.js | Give it more time | Extend budget | Continuing… | Work resumes |
| app.js | Give tests 45 more minutes | Extend tests | Continuing… | Checks resume |
| app.js | Accept anyway | Accept override | Accepting… | Landing or completion |
| app.js | Accept and land | Accept result | Accepting… | Updated task |
| app.js | Accept | Finish task | Accepting… | Done |
| app.js | Hand off to project | Transfer work | Handing off… | Updated board |
| app.js | Land it now | Queue code | Queuing… | Live checks |
| app.js | Create a fix task | Reopen problem | Creating… | Fix task |
| app.js | Accept and put the rest in a follow-up task | Move findings and accept | Loading findings then queuing | Follow-up and acceptance |
| app.js | Split this task | Move findings | Loading findings then queuing | Follow-up and updated task |
| app.js | Move to backlog | Defer task | Moving to backlog… | Backlog |
| app.js | Stop and move to backlog | Pause work | Moving to backlog… | Preserved work |
| app.js | Start it | Start dependency | Starting… | Updated dependency |
| app.js | Stop waiting for it | Remove dependency | Removing dependency… | Updated dependencies |
| app.js | Ask an agent to diagnose | Diagnose build | Working… | Diagnosis |
| app.js | Finish without the agent's build | Finish intervention | Working… | Updated task |
| app.js | Install this copy's dependencies again | Repair dependencies | Working… | Build details |
| app.js | Reinstall CocoaPods here | Repair pods | Working… | Build details |
| app.js | Accept CocoaPods lockfile | Accept repair | Working… | Build details |
| app.js | Stop the leftover build | Stop process | Working… | Build details |
| app.js | Clear this project's build folder (repair) | Repair cache | Working… | Build details |
| app.js | Restart the simulator service | Repair simulator | Working… | Build details |
| app.js | Build again | Retry build | Working… | Live build |
| app.js | Run check again | Retry gate | Working… | Check result |
| app.js | Open in Finder | Reveal folder | Opening Finder… | Opened confirmation |
| app.js | Clear this project's build folder | Remove artifacts | Clearing build files… | Updated sizes |
| app.js | Remove build cache | Remove cache | Cleaning up… | Updated storage |
| app.js | Clean up now | Remove files | Cleaning up… | Updated storage |
| app.js | Clean up all | Remove eligible files | Cleaning up… | Storage and health |
| app.js | Clear prepared files | Remove prepared cache | Clearing prepared files… | Updated size |
| app.js | Watch in Terminal | Watch task | Working… | Terminal opens |
| app.js | Open in Terminal | Open directory | Working… | Opened confirmation |
| app.js | Update the Jira ticket | Sync ticket | Updating Jira… | Refreshed task |
| app.js | Try the Jira update again | Retry sync | Updating Jira… | Sync result |
| app.js | Refresh and review | Refresh map | Refreshing the map… | Updated overview |
| app.js | Draft a rule | Request help | Thinking… | Draft or question |
| app.js | Add to rules | Apply draft | Saving… | Saved rules |
| app.js | Connect Jira | Save connection | Saving… | Workflow choices |
| app.js | Use the same Jira connection as | Reuse connection | Saving… | Workflow choices |
| app.js | Disconnect Jira | Remove connection | Saving… | Disconnected |
| app.js | Connect this bot | Save connection | Saving… | Pairing instructions |
| app.js | Use the same bot as | Reuse connection | Saving… | Connection status |
| app.js | Disconnect Telegram | Remove connection | Saving… | Disconnected |
| app.js | Check pairing | Fetch pairing | Checking… | Connection or instructions |
| app.js | Jira project checkbox | Save association | Saving… | Workflow choices |
| app.js | When work starts, move the ticket to | Set start status | Saving… | Saved setting |
| app.js | When you accept, move the ticket to | Set finish status | Saving… | Saved setting |
| app.js | And assign it to | Set assignee | Saving… | Saved setting |
| page-plan-approval.js | Approve and start | Approve plan | Approving… | Queued work |
| page-plan-approval.js | Approve, start later | Defer plan | Saving… | Approved backlog |
| page-plan-approval.js | Ask for changes | Revise plan | Sending… | Planning resumes |
| page-plan-approval.js | Update the plan | Refresh plan | Sending… | Planning resumes |
| page-plan-approval.js | Run as planned | Approve plan | Approving… | Queued work |
| page-plan-approval.js | Cancel this task | Cancel plan | Cancelling… | Cancelled |
| page-plan-approval.js | Approve to continue | Allow flagged plan | Approving… | Work resumes |
| page-plan-approval.js | Stop and send changes | Interrupt work | Stopping… | Plan request |
| page-plan-approval.js | Create follow-up task | Save omitted item | Working… | Task link |
| stop-actions.js | Ask for changes | Request cleanup | Sending back… | Work resumes |
| stop-actions.js | Scan again | Retry scan | Scanning… | Check result |
| stop-actions.js | Not a secret, allow this once | Record exception | Allowing… | Landing status |
| stop-actions.js | Apply the proposals that still fit and refresh the others | Recheck proposals | Checking approved changes… | Updated proposals |
| page-task.js | Raise risk | Save review minimum | Working… | Updated risk |
| page-task.js | Suggest a shorter title | Generate suggestion | Suggesting a shorter title… | Preview |
| page-task.js | Use this title | Save suggestion | Saving title… | Updated title |
| page-task.js | Save | Save edits and files | Working… then Attaching images… | Updated task |
| page-task.js | Start now | Start backlog task | Working… | Updated stage |
| page-task.js | Start anyway | Override overlap | Working… | Updated queue |
| page-task.js | Kind of task | Save category | Saving task kind… | Updated category |
| page-task.js | Approve batch | Submit order | Working… | Updated batch |
| page-task.js | Use this as the release build | Set launch target | Working… | Updated launch check |
| page-task.js | Release build opened past the splash screen | Confirm launch | Working… | Updated check |
| page-task.js | Mark resolved and try again | Resume task | Working… | Updated task |
| page-task.js | Wait for named tasks | Save dependencies | Working… | Waiting state |
| page-task.js | Run base again | Retry base check | Working… | Updated check |
| page-task.js | This finding was wrong | Correct review | Working… | Updated finding |
| page-task.js | Overview | Fetch summary | Loading… | Overview |
| page-task.js | Checks | Fetch checks | Loading… | Checks and findings |
| page-task.js | History | Fetch events | Loading… | History |
| page-task.js | Changes | Fetch changes | Loading changes… | Diff |
| page-task.js | Review in Changes | Fetch changes | Loading changes… | Diff |
| page-task.js | See open findings in Checks | Fetch findings | Loading… | Findings |
| page-task.js | Conversation with the agent | Open section and fetch conversation | Open section, no loading text | Message box with messages or inline error |
| page-task.js | Ask about this change | Open section and fetch conversation | Open section, no loading text | Message box with messages or inline error |
| page-check-verdicts.js | Real fault | Save verdict | Working… | Mark and explanation |
| page-check-verdicts.js | False alarm | Save verdict | Working… | Mark and explanation |
| team.js | Agents | Save team | Working… | Updated task |
| diff.js | Only what changed since I last looked | Filter diff | Existing diff | Filtered changes |
| page-merge-review.js | Merge review | Fetch comparison | Checking the conflict… | Resolution comparison |
| page-try.js | Try it now | Launch target | Starting Try it… | Live status |
| page-try.js | Full build | Launch build | Starting Try it… | Live build |
| page-try.js | Do a full build instead | Replace fast run | Starting Try it… | Full build status |
| page-try.js | Build and try | Launch target | Starting Try it… | Live status |
| page-try.js | Build and try (Android) | Build and install | Starting Try it… | Device status |
| page-try.js | Stop | Stop trial | Stopping Try it… | Stopped |
| page-try.js | Check again (Android) | Reload emulators | Checking for Android emulators… | Device choices |
| page-try.js | Check again (devices) | Reload devices | Checking… | Device choices |
| page-try.js | Install | Install on device | Installing… | Device result |
| page-try.js | Install on selected devices | Install on selection | Installing… | Device results |
| page-try.js | Clean build and install | Clean and install | Installing… | Device results |
| page-try.js | Refresh the copy | Update copy | Refreshing the copy… | Current copy |
| page-try.js | Run it | Run command | Starting Try it… | Output |
| page-try.js | Accept and land | Accept tested work | Accepting… | Landing |
| page-try.js | Ask for changes | Submit note | Sending… | Work resumes |
| page-project.js | Add task | Create task | Adding… | Updated project |
| page-project.js | Start research | Create research | Adding… | Research task |
| page-project.js | Save to backlog | Save deferred work | Adding… | Updated backlog |
| page-project.js | Starts after, branch and links | Fetch branches | Loading branches… | Branch choices |
| page-project.js | For 1 day | Snooze | Saving snooze… | Updated list |
| page-project.js | For 1 week | Snooze | Saving snooze… | Updated list |
| page-project.js | Until I reopen it | Snooze | Saving snooze… | Updated list |
| page-project.js | Wake | End snooze | Saving snooze… | Active task |
| page-project.js | Show more finished tasks and reports | Fetch results | Loading finished tasks… | More results |
| backlog-rows.js | Move up | Reorder | Working… | Updated position |
| backlog-rows.js | Move down | Reorder | Working… | Updated position |
| backlog-rows.js | Drag backlog row | Reorder | Existing list | Updated position |
| backlog-rows.js | Start | Start task | Working… | Updated backlog |
| page-tickets.js | From Jira | Fetch tickets | Loading tickets… | Ticket list |
| page-tickets.js | Refresh Jira | Reload tickets | Loading tickets… | Fresh tickets |
| page-tickets.js | Ticket title | Fetch details | Loading the ticket… | Description and comments |
| page-tickets.js | Update Jira | Sync task | Updating Jira… | Ticket state |
| page-tickets.js | Mark ready for testing | Update status | Updating Jira… | Confirmation |
| page-tickets.js | Work on this | Import ticket | Starting… | Imported task |
| page-tickets.js | Start selected | Start work | Starting… | Started count or batch |
| page-tickets.js | Plan next items | Start batch | Disabled | Batch task |
| features.js | Create feature | Create branch | Creating the feature branch… | Updated list |
| features.js | Move task (project) | Assign feature | Working… | Updated stories |
| features.js | Abandon feature | Close feature | Working… | Updated list |
| features.js | Try the feature | Prepare trial | Working… | Trial task |
| features.js | Try branch as it is now | Prepare base copy | Fetching then preparing copy | Try it opens |
| features.js | Refresh the copy | Update base copy | Fetching then preparing copy | Try it opens |
| features.js | Move task (task page) | Change destination | Moving… | Destination or refusal |
| features.js | Stop task waiting on dependency | Remove wait | Working… | Retry instructions |
| features.js | Feature branch | Generate notes | Writing notes for testers… | Prefilled notes |
| features.js | Feature builds | Open section and generate notes for the chosen branch | Writing notes for testers… | Prefilled notes or error with how to retry |
| features.js | Refill from stories | Regenerate notes | Writing notes for testers… | Updated notes |
| page-feature-finish.js | Check the whole feature | Create review | Starting the review… | Review task |
| page-feature-finish.js | Update and check feature | Update and review | Starting the review… | Review task |
| page-feature-finish.js | Try the whole feature | Create trial | Preparing Try it… | Try it opens |
| page-feature-finish.js | Update and check again | Requeue checks | Queuing checks… | Refreshed review |
| page-feature-finish.js | Accept and land | Accept feature | Starting to land… through repaints | Live landing or inline failure |
| page-feature-finish.js | Cancel review | Remove review copy | Cancelling the review… or wait explanation | Refreshed task or active request continues |
| page-feature-finish.js | View combined changes | Fetch diff | Loading changes… | Combined diff |
| page-release.js | Check again | Check readiness | Checking release readiness… | Check results |
| page-release.js | Rewrite the notes | Generate notes | Writing notes for testers… | New notes |
| page-release.js | Cut build from base | Start release | Starting the release… | Release status |
| page-release.js | Cut from base anyway | Confirm release | Starting the release… | Release status |
| page-release.js | Cut feature build | Start feature release | Starting the release… | Feature status |
| page-release.js | Stop release | Cancel release | Stopping the release… | Updated status |
| page-release.js | Stop feature build | Cancel feature release | Stopping the release… | Updated status |
| page-release.js | Stop (export) | Cancel export | Stopping the release… | Export state |
| page-release.js | Push it now | Push version | Pushing the version commit… | Push result |
| page-release.js | Share it | Save shared file | Adding the file… | Updated preflight |
| page-release.js | Kept on this Mac | Open section and fetch storage | Loading storage… | Storage details or error with how to retry |
| page-release.js | Delete | Remove artifact | Working… | Updated storage |
| page-release.js | Forget | Remove missing record | Working… | Updated storage |
| page-release.js | Remove the release copy | Delete copy | Working… | Updated storage |
| page-release.js | Make export | Start export | Starting the build… | Export progress |
| page-release.js | Show the file in Finder | Reveal export | Opening Finder… | Finder opens |
| page-release.js | Show in Finder | Reveal artifact | Opening Finder… | Finder opens |
| page-release-android.js | Check setup again | Check setup | Checking Android release setup… | Results |
| page-release-android.js | Cut Android build | Start release | Starting Android release… | Android status |
| page-release-android.js | Stop Android release | Cancel release | Stopping Android release… | Updated status |
| page-release-android.js | Push it now | Push version | Pushing the version commit… | Push result |
| page-release-android.js | Save Android signing | Validate settings | Checking Android signing… | Saved confirmation |
| page-release-android.js | Remove Play key | Remove configuration | Checking Android signing… | Updated settings |
| page-context.js | Build the first spec | Generate spec | Building… | Spec totals |
| page-context.js | Rebuild | Regenerate spec | Building… | Updated spec |
| page-context.js | Save budgets | Save limits | Saving… | Confirmation |
| page-context.js | Save rules or agent file | Save edits | Saving… | Saved rules or proposal |
| page-context.js | Approve selected | Approve proposals | Approving… | Updated counts |
| page-context.js | Approve | Accept proposal | Approving… | Updated proposal |
| page-context.js | Approve refreshed edit | Accept revised proposal | Approving… | Updated proposal |
| page-context.js | Reject | Reject proposal | Rejecting… | Removed from waiting |
| page-context.js | Suggest rule moves and checks | Review rules | Reviewing rules… | Proposal counts |
| page-context.js | Review this project now | Queue review | Requesting review… | Review status |
| page-context.js | Skill On/Off | Save enabled state | Saving… | Confirmed switch |
| page-context.js | Read this skill | Fetch instructions | Loading skill… | Skill text |
| page-context.js | Load text previews | Fetch files | Loading files… | Previews |
| page-context.js | Evaluate | Evaluate linked material | Evaluating… | Saved evaluation |
| page-context.js | Propose the ticked ones | Create proposals | Proposing… | Waiting count |
| page-context.js | Fetch a single skill | Fetch material | Fetching… | Preview |
| page-context.js | Add it to the changes waiting for you | Propose skill | Adding… | Updated proposals |
| context-notes.js | Keep | Extend eligibility | Saving… | Updated retirement date |
| context-notes.js | Bring back | Restore note | Restoring… | Active note |
| context-notes.js | Delete note | Delete note | Deleting… | Note removed |
| page-notes.js | Search notes | Search knowledge | Searching… | Matches |
| page-notes.js | Add (files) | Import sources | Adding file… | Added count |
| page-notes.js | Add (URLs) | Import pages | Disabled | Added count |
| page-notes.js | Create note | Create file | Working… | New note |
| page-notes.js | Save note | Write file | Saving… | Saved note |
| page-notes.js | Keep it | Retain note | Working… | Confirmation |
| page-notes.js | Retire now | Retire note | Working… | Confirmation |
| page-notes.js | Use for agents | Save access | Saving the note… | Confirmed switch |
| page-notes.js | Save title | Rename source | Saving the note… | New title |
| page-notes.js | Refresh page | Fetch source | Refreshing the source… | Updated source |
| page-notes.js | Summarise again | Regenerate summary | Summarising… | Summary status |
| page-notes.js | Delete source | Remove source | Deleting the note… | Notes list |
| decisions.js | Project decisions | Fetch records | Loading decisions… | Decision list |
| decisions.js | Retry loading decisions | Retry read | Loading decisions… | Decisions or error |
| decisions.js | Save decision | Record decision | Working… | Updated list |
| chat.js | Send | Submit message | Sending… | Message and response |
| chat.js | Start a new conversation | Archive conversation | Disabled | Empty conversation |
| chat.js | Current conversation | Fetch current chat | Disabled | Current messages |
| chat.js | Earlier conversation title | Fetch archive | Disabled | Archived messages |
| chat.js | Add to this task (suggestion) | Apply amendment | Disabled | Done |
| chat.js | Apply project setting | Save suggestion | Disabled | Done |
| chat.js | Apply setting | Save suggestion | Disabled | Done |
| chat.js | Apply rule | Apply rule | Disabled | Done or task link |
| chat.js | Apply skill | Apply skill | Disabled | Done or task link |
| chat.js | Apply agent | Apply agent | Disabled | Done or task link |
| chat.js | Add to this task (message) | Append message | Working… | Added |
| page-project-chat.js | Turn this into a task | Convert conversation | Disabled | New task |
| page-project-chat.js | Turn these changes into a task | Preserve changes | Disabled | New task |
| suggested-tasks.js | Try loading again | Fetch suggestions | Loading suggestions… | Suggestions |
| suggested-tasks.js | Make this a task | Create task | Making tasks… | Task link |
| suggested-tasks.js | Make in project | Create in project | Making tasks… | Task link |
| suggested-tasks.js | Make all tasks | Create group | Making tasks… | Task links |
| suggested-tasks.js | Finish making the tasks | Resume creation | Making tasks… | Task links |
| page-machine.js | While I'm using the Mac, Foreman may use | Save CPU share | Working… | Confirmation |
| page-machine.js | Tidy this file | Create maintenance task | Queuing a tidy task… | Task link |
| page-machine.js | Clear saved base results | Clear cache | Clearing the saved results… | Confirmation |
| page-machine.js | Repair action | Run repair | Checking the repair… | Outcome |
| page-machine.js | Provider test action | Test provider | Checking the repair… | Result |
| page-machine.js | Looks right, use it | Approve rule | Saving the alert setting… | Trial marked seen |
| page-machine.js | Looks right, allow messages | Allow alerts | Saving the alert setting… | Trial marked seen |
| page-machine.js | Silence | Mute alert | Saving the alert setting… | Silenced |
| page-machine.js | Turn back on | Restore alert | Saving the alert setting… | Restored |
| page-machine.js | Move to front | Reprioritize task | Moving to the front… | Updated queue |
| page-project-new.js | Choose a folder | Open picker | Waiting for you to choose… | Repository check |
| page-project-new.js | Check folder | Inspect repository | Checking… | Detected setup |
| page-project-new.js | Download and check | Clone a Git repository into a new folder | Downloading… and Git progress | Folder checked |
| page-project-new.js | Stop | Stop the project download | Stopping… | Partial download removed |
| page-project-new.js | Matching folder choice | Check folder | Checking… | Detected setup |
| page-project-new.js | Start a git repository in this folder | Initialize repository | Starting… | Repository rechecked |
| page-project-new.js | Add project | Save project | Adding… | Project opens |
| setup.js | Look again | Reinspect setup | Looking… | Detected settings |
| setup.js | Ask an agent to work out the setup | Inspect new project | Working out the setup… | Proposed settings |
| setup.js | Ask an agent | Review setup | Working out the setup… | Proposed changes |
| setup.js | Use this | Apply recommendation | Saving… | Saved or populated field |
| setup.js | Use the detected command (compile) | Save command | Saving… | Updated command |
| setup.js | Use the detected command (release) | Save command | Saving… | Updated command |
| setup.js | Create a task to change this | Save follow-up | Working… | Task link |
| page-setup.js | Install Git | Install Git | Running… | Setup result |
| page-setup.js | Update Node | Update runtime | Running… | Setup instructions |
| page-setup.js | Install Claude | Install provider | Running… | Installation result |
| page-setup.js | Install Codex | Install provider | Running… | Installation result |
| page-setup.js | Try again | Retry setup | Running… | Updated output |
| page-setup.js | Sign in to Claude | Open sign-in | Working… | Terminal instructions |
| page-setup.js | Sign in to Codex | Open sign-in | Working… | Terminal instructions |
| page-setup.js | Turn on start at login | Enable login item | Checking start at login… | Setup confirmation |
| page-setup.js | Start at login with the new Node | Update login item | Foreman is restarting… | Setup rechecked |
| page-setup.js | Restart Foreman | Restart runtime | Foreman is restarting… | Setup rechecked |
| page-setup.js | Use the recommended settings | Apply defaults | Working… | Applied settings |
| page-settings.js | Check everything | Run health checks | Checking… | Health results |
| page-settings.js | Check remotes | Verify repositories | Checking… | Remote results |
| page-settings.js | Check agent CLIs | Test agents | Checking… | Agent results |
| page-settings.js | Check disk space | Measure storage | Checking… | Disk results |
| page-settings.js | Check secret files | Verify protection | Checking… | Health results |
| page-settings.js | Morning summary | Save schedule | Saving… | Saved and Undo |
| page-settings.js | Send summary now | Send summaries | Sending… | Delivery counts |
| page-settings.js | Refresh readings | Fetch readings | Disabled | Updated readings |
| page-settings.js | Tasks per landing batch | Save limit | Saving… | Saved and Undo |
| page-settings.js | Test files at once | Save concurrency | Saving… | Saved and Undo |
| page-settings.js | Terminal app | Save application | Saving… | Saved and Undo |
| page-settings.js | Start Foreman when you log in | Change login item | Saving… | Updated setting |
| page-settings.js | Time limit (minutes) | Save review budget | Saving… | Saved and Undo |
| page-settings.js | Token limit | Save review budget | Saving… | Saved and Undo |
| page-settings.js | Provider switch | Enable provider | Saving… | Updated routing |
| page-settings.js | Provider allowance limit | Save ceiling | Saving… | Updated routing |
| page-settings.js | Test provider now | Test subscription | Testing… | Test result |
| page-settings.js | Raise coding effort or switch models | Save escalation | Saving… | Updated model information |
| page-settings.js | Provider retry limit | Save ceiling | Saving… | Updated model information |
| page-settings.js | Check for new models | Refresh catalog | Refreshing models… | Model choices |
| page-settings.js | Board address for links | Save address | Saving… | Saved and Undo |
| page-settings.js | Other address the board is also reached at | Save address | Saving… | Saved and Undo |
| page-settings.js | Allowed Tailscale login | Save access | Saving… | Saved and Undo |
| page-settings.js | Proxy address | Save address | Saving… | Proxy status |
| page-settings.js | Allowed sign-in | Save login | Saving… | Proxy status |
| page-settings.js | Create secret | Generate configuration | Generating… | One-time display |
| page-settings.js | Regenerate secret | Replace configuration | Generating… | One-time display |
| page-settings.js | Update Foreman automatically | Save policy | Saving… | Saved and Undo |
| page-settings.js | Commits behind the base | Save map threshold | Saving… | Saved and Undo |
| page-settings.js | Days behind the base | Save map threshold | Saving… | Saved and Undo |
| settings-controls.js | Undo setting | Restore choice | Saving… | Restored |
| model-table.js | Model selector | Save model rule | Saving… | Updated routing |
| model-table.js | Effort selector | Save effort rule | Saving… | Updated routing |
| page-models.js | Apply | Apply suggestion | Saving… | Updated recommendation |
| page-models.js | Apply all | Apply suggestions | Saving… | Updated recommendations |
| page-models.js | Dismiss | Remove suggestion | Saving… | Updated list |
| page-models.js | Undo | Restore model choice | Saving… | Updated history |
| page-project-settings.js | Map this project | Generate map | Working… then Mapping… | Draft or progress |
| page-project-settings.js | Use this map | Approve map | Working… | Updated map |
| page-project-settings.js | Undo learned isolation | Restore scheduling | Undoing learned isolation… | Updated test list |
| page-project-settings.js | Learned tests that run alone | Open section and fetch learned tests | Loading learned tests… | Learned tests, empty explanation or error with how to retry |
| page-project-settings.js | Tasks on their way to landing | Save limit | Saving… | Saved and Undo |
| page-project-settings.js | Keep a standing spec | Save preference | Saving… | Saved and Undo |
| page-project-settings.js | Reference folders and files | Save paths | Saving… | Saved and Undo |
| page-project-settings.js | Keep a project map | Save preference | Saving… | Map controls |
| project-fields.js | Name | Save project name | Saving… | Saved and Undo |
| project-fields.js | Start new work from | Save branch | Saving… | Saved and Undo |
| project-fields.js | Task number prefix | Save prefix | Saving… | Saved and Undo |
| project-fields.js | Keep my local base branch up to date | Save synchronization | Saving… | Saved and Undo |
| project-fields.js | Project colour | Save colour | Saving… | Updated colour |
| project-fields.js | Compile the app when a task changes native files | Save compile rule | Saving… | Saved and Undo |
| project-fields.js | Simulator compile command | Save command | Saving… | Saved and Undo |
| project-fields.js | Check release builds on iOS and Android before a task is ready | Save launch rule | Saving… | Saved and Undo |
| project-fields.js | Release simulator build command | Save command | Saving… | Saved and Undo |
| project-fields.js | Check plans before approval | Save preference | Saving… | Saved and Undo |
| project-fields.js | Approve plans automatically | Save preference | Saving… | Saved and Undo |
| project-fields.js | Research may use the web | Save preference | Saving… | Saved and Undo |
| project-fields.js | Research time limit | Save duration | Saving… | Saved and Undo |
| project-fields.js | Research token limit | Save allowance | Saving… | Saved and Undo |
| project-fields.js | Research agent | Save provider | Saving… | Saved and Undo |
| project-fields.js | Research model | Save model | Saving… | Saved and Undo |
| project-fields.js | Research effort | Save effort | Saving… | Saved and Undo |
| team.js | Use teams for broad research | Save preference | Saving… | Saved and Undo |
| project-fields.js | Get it ready | Save preparation | Saving… | Saved and Undo |
| project-fields.js | Package folders | Save paths | Saving… | Saved and Undo |
| project-fields.js | CocoaPods folders | Save paths | Saving… | Saved and Undo |
| project-fields.js | Generated native folders | Save paths | Saving… | Saved and Undo |
| project-fields.js | Dependency install command | Save command | Saving… | Saved and Undo |
| project-fields.js | CocoaPods command | Save command | Saving… | Saved and Undo |
| project-fields.js | Build folder | Save path | Saving… | Saved and Undo |
| project-fields.js | Local files each task needs | Save paths | Saving… | Saved and Undo |
| project-fields.js | Allow agents to read file | Save permission | Saving… | Saved and Undo |
| project-fields.js | Other files to protect | Save paths | Saving… | Saved and Undo |
| setup.js | Keep finished copies for N days | Save retention | Saving… | Saved and Undo |
| project-fields.js | Type check | Save command | Saving… | Saved and Undo |
| project-fields.js | Fail on any type error | Save strictness | Saving… | Saved and Undo |
| project-fields.js | Lint | Save command | Saving… | Saved and Undo |
| project-fields.js | Related tests | Save command | Saving… | Saved and Undo |
| project-fields.js | Picture update command | Save command | Saving… | Saved and Undo |
| project-fields.js | Run the full suite at landing | Save timing | Saving… | Saved and Undo |
| project-fields.js | Full test suite | Save command | Saving… | Saved and Undo |
| project-fields.js | Test files at once | Save limit | Saving… | Saved and Undo |
| project-fields.js | Always run these tests | Save required tests | Saving… | Saved and Undo |
| project-fields.js | Add a file to always run these tests | Append required test | Saving… | Saved and Undo |
| project-fields.js | Tests that must run alone | Save isolated tests | Saving… | Saved and Undo |
| project-fields.js | Add a file to tests that must run alone | Append isolated test | Saving… | Saved and Undo |
| project-fields.js | Security review paths | Save scope | Saving… | Saved and Undo |
| project-fields.js | Allow quick changes | Save policy | Saving… | Saved and Undo |
| project-fields.js | Maximum changed lines | Save limit | Saving… | Saved and Undo |
| project-fields.js | Maximum changed files | Save limit | Saving… | Saved and Undo |
| project-fields.js | Checks | Save checks | Saving… | Saved and Undo |
| project-fields.js | Run this project's checks one at a time | Save scheduling | Saving… | Saved and Undo |
| project-fields.js | Try it | Save commands | Saving… | Saved and Undo |
| project-fields.js | Android command | Save command | Saving… | Saved and Undo |
| project-fields.js | Release build target | Save target | Saving… | Saved and Undo |
| project-fields.js | Prove simulator fixes with screenshots | Save preference | Saving… | Saved and Undo |
| project-fields.js | Screen proof command | Save command | Saving… | Saved and Undo |
| project-fields.js | Release command | Save command | Saving… | Saved and Undo |
| project-fields.js | Extra checks before a release | Save commands | Saving… | Saved and Undo |
| project-fields.js | Style for tester notes | Save preference | Saving… | Saved and Undo |
| project-fields.js | Save release notes into the repo | Save preference | Saving… | Saved and Undo |
| project-fields.js | Release notes file path | Save path | Saving… | Saved and Undo |
| project-fields.js | Things to make for a release | Save exports | Saving… | Saved and Undo |
| project-fields.js | Usual coder | Save agent | Saving… | Saved and Undo |
| project-fields.js | Shared rules file | Save mode | Saving… | Saved and Undo |
| project-fields.js | Shared rules file path | Save path | Saving… | Saved and Undo |
| project-fields.js | Rules for agents | Save rules | Saving… | Saved and Undo |
| project-fields.js | Jira project keys | Save associations | Saving… | Workflow choices |
| page-usage.js | Project | Fetch usage | Updating usage… | Updated figures |
| page-usage.js | 7 days | Fetch weekly usage | Updating usage… | Updated figures |
| page-usage.js | 14 days | Fetch fortnight usage | Updating usage… | Updated figures |
| page-usage.js | 30 days | Fetch monthly usage | Updating usage… | Updated figures |
| page-usage.js | All time | Fetch full usage | Updating usage… | Updated figures |
| page-usage.js | Apply tuning | Save changes | Applying… | Confirmation |
| page-usage.js | Apply plan check | Enable checks | Applying… | Confirmation |
| page-usage.js | Apply review rule | Create proposal | Applying… | Proposal link |
| page-usage.js | Dismiss tuning | Remove suggestion | Dismissing… | Updated list |
| page-usage.js | Undo tuning | Revert changes | Undoing… | Confirmation |
| page-usage.js | Undo plan check | Restore preference | Undoing… | Confirmation |
| page-usage.js | Undo review rule | Reject proposal | Undoing… | Updated state |
| jump.js | Search or jump | Fetch tasks | Search hint | Task choices |
| jump.js | Search input | Search knowledge | Searching… | Matches |
| jump.js | Try again | Reload search | Searching… | Results or error |
| page-search.js | Search | Search knowledge | Searching… | Grouped results |
